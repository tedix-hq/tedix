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
import { germanCopy } from "@/shared/os-copy-de";
import { usePrincipalOptions } from "./work-form-pickers";
import { useWorkPrincipalNames } from "./work-operations-hooks";
import { Picker } from "./workspace-work-pickers";
import { dateLabel, label } from "./workspace-work-timeline";

const actions = (): {
	value: BulkAction;
	label: string;
	name: string;
	everyone?: boolean;
}[] => [
	{
		value: "owner",
		label: germanCopy("Assign human owner", "Verantwortliche Person setzen"),
		name: germanCopy("Owner", "Verantwortlich"),
	},
	{
		value: "due",
		label: germanCopy("Set due date", "Fälligkeit setzen"),
		name: germanCopy("Due date", "Fälligkeit"),
		everyone: true,
	},
	{
		value: "priority",
		label: germanCopy("Set priority", "Priorität setzen"),
		name: germanCopy("Priority", "Priorität"),
		everyone: true,
	},
	{
		value: "size",
		label: germanCopy("Set size label", "Größe setzen"),
		name: germanCopy("Size label", "Größe"),
	},
	{
		value: "project",
		label: germanCopy("Move to project", "In Projekt verschieben"),
		name: germanCopy("Project", "Projekt"),
	},
	{
		value: "group",
		label: germanCopy("Move to work group", "In Aufgabengruppe verschieben"),
		name: germanCopy("Work group", "Aufgabengruppe"),
	},
];
const needed = (action: BulkAction): string =>
	({
		project: germanCopy(
			"Choose a destination project to see what will change",
			"Wähle ein Zielprojekt, um die Änderung zu sehen",
		),
		owner: germanCopy(
			"Choose a new owner to see what will change",
			"Wähle eine neue verantwortliche Person, um die Änderung zu sehen",
		),
		due: germanCopy(
			"Choose a new due date to see what will change",
			"Wähle ein neues Fälligkeitsdatum, um die Änderung zu sehen",
		),
		priority: germanCopy(
			"Choose a new priority to see what will change",
			"Wähle eine neue Priorität, um die Änderung zu sehen",
		),
		size: germanCopy(
			"Choose a new size label to see what will change",
			"Wähle eine neue Größe, um die Änderung zu sehen",
		),
		group: germanCopy(
			"Choose a destination work group to see what will change",
			"Wähle eine Ziel-Aufgabengruppe, um die Änderung zu sehen",
		),
	})[action];
const valueLabel = (value: string): string => {
	const german: Record<string, string> = {
		urgent: "Dringend",
		high: "Hoch",
		normal: "Normal",
		low: "Niedrig",
		small: "Klein",
		medium: "Mittel",
		large: "Groß",
	};
	return germanCopy(label(value), german[value] ?? label(value));
};
const priorities = () =>
	["urgent", "high", "normal", "low"].map((value) => ({
		value,
		label: valueLabel(value),
	}));
const NO_SIZE = "none";
const sizes = () => [
	...["small", "medium", "large"].map((value) => ({
		value,
		label: valueLabel(value),
	})),
	{ value: NO_SIZE, label: germanCopy("No size label", "Keine Größe") },
];

const tasks = (count: number) =>
	`${count} ${count === 1 ? germanCopy("task", "Aufgabe") : germanCopy("tasks", "Aufgaben")}`;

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
			name={germanCopy("Human owner", "Verantwortliche Person")}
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
					{
						value: "",
						label: germanCopy(`Choose ${name.toLowerCase()}`, `${name} wählen`),
					},
					...options,
				]}
			/>
			{loading ? (
				<Text role="caption">
					{germanCopy("Loading choices…", "Auswahl wird geladen …")}
				</Text>
			) : null}
			{failed ? (
				<Button type="button" size="sm" variant="outline" onClick={retry}>
					{germanCopy(
						"Choices unavailable. Retry",
						"Auswahl nicht verfügbar. Erneut versuchen",
					)}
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
					{germanCopy("Load more", "Mehr laden")}
				</Button>
			) : null}
			{!loading && !failed && !more && options.length === 0 ? (
				<Text role="caption" tone="secondary">
					{germanCopy(
						"Nothing to choose yet. Pick another action.",
						"Noch nichts zur Auswahl. Wähle eine andere Aktion.",
					)}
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
			? [
					{
						value: "current",
						label: germanCopy(
							"Each task’s current group",
							"Bisherige Gruppe jeder Aufgabe",
						),
					},
				]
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
		actions().find((entry) => entry.value === value)!.name;
	const current = (item: BulkTask) => {
		if (action === "owner")
			return workOwnerName(
				item.accountableOwnerType,
				item.accountableOwnerId,
				principalNames,
			);
		if (action === "due") {
			const day = workCalendarDay(item.dueDate);
			return day
				? germanCopy(`due ${dateLabel(day)}`, `fällig ${dateLabel(day)}`)
				: germanCopy("no due date", "ohne Fälligkeit");
		}
		if (action === "priority") return valueLabel(item.priority);
		if (action === "size")
			return taskSize(item)
				? valueLabel(taskSize(item))
				: germanCopy("no size label", "ohne Größe");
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
				{undo.isPending
					? germanCopy("Undoing…", "Wird rückgängig gemacht …")
					: germanCopy(
							`Undo ${tasks(undoable)}`,
							`${tasks(undoable)} zurücksetzen`,
						)}
			</Button>
		) : null;
	const undoStatus = undo.data ? (
		<>
			<p role="status">
				{germanCopy(
					`Earlier values restored on ${tasks(undo.data.restored)}.`,
					`Frühere Werte bei ${tasks(undo.data.restored)} wiederhergestellt.`,
				)}
			</p>
			<Failures
				name={germanCopy(
					"Tasks Undo left alone",
					"Von „Rückgängig“ ausgelassen",
				)}
				list={undo.data.failures}
			/>
		</>
	) : null;

	// Closing the window keeps the one chance to undo on the task list.
	if (!open) {
		if (!batch || !result || !undoable) return null;
		return (
			<div className="grid gap-2 rounded-lg border border-kumo-line p-3">
				<div className="flex flex-wrap items-center gap-2">
					<Text>
						{germanCopy(
							`${fieldName(batch.action)} changed on ${tasks(undoable)}.`,
							`${fieldName(batch.action)} bei ${tasks(undoable)} geändert.`,
						)}
					</Text>
					{undoButton}
				</div>
				{undoStatus}
			</div>
		);
	}

	const unavailable = context.isPending
		? germanCopy("Checking permissions…", "Berechtigungen werden geprüft …")
		: checkingAccess
			? germanCopy(
					"Checking which tasks you can edit…",
					"Es wird geprüft, welche Aufgaben du bearbeiten kannst …",
				)
			: accessFailed
				? germanCopy(
						"Your access to these tasks could not be checked. Close this window and try again.",
						"Dein Zugriff auf diese Aufgaben ließ sich nicht prüfen. Schließe das Fenster und versuche es erneut.",
					)
				: selectionChanged
					? germanCopy(
							"The selection changed. Close this window and review the tasks still in this view.",
							"Die Auswahl hat sich geändert. Schließe das Fenster und prüfe die Aufgaben in dieser Ansicht.",
						)
					: !eligible.length
						? germanCopy(
								"None of the selected tasks can be changed this way.",
								"Keine der ausgewählten Aufgaben lässt sich so ändern.",
							)
						: action === "group" && sourceOptions.length === 0
							? germanCopy(
									"Select tasks that share a source group, or tasks in at most one group each.",
									"Wähle Aufgaben mit gemeinsamer Gruppe oder mit höchstens einer Gruppe je Aufgabe.",
								)
							: destination && !changing.length
								? germanCopy(
										"Every task you can change already has this value.",
										"Alle änderbaren Aufgaben haben diesen Wert schon.",
									)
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
					<DialogTitle>
						{germanCopy(`Change ${tasks(count)}`, `${tasks(count)} ändern`)}
					</DialogTitle>
					<DialogDescription>
						{batch
							? `${fieldName(batch.action)} · ${batch.destination.label}`
							: germanCopy(
									"Change one field on all the selected tasks.",
									"Ändere ein Feld bei allen ausgewählten Aufgaben.",
								)}
					</DialogDescription>
				</DialogHeader>
				{batch ? (
					<>
						<p role="status">
							{save.isPending
								? germanCopy(
										`Updating ${tasks(count)}…`,
										`${tasks(count)} werden geändert …`,
									)
								: germanCopy(
										`${tasks(result?.applied ?? 0)} changed.`,
										`${tasks(result?.applied ?? 0)} geändert.`,
									)}
						</p>
						<Failures
							name={germanCopy(
								"Task updates that did not finish",
								"Nicht abgeschlossene Änderungen",
							)}
							list={result?.failures ?? []}
						/>
						{skipped.length ? (
							<Text>{germanCopy("Skipped:", "Übersprungen:")}</Text>
						) : null}
						<Failures
							name={germanCopy("Skipped tasks", "Übersprungene Aufgaben")}
							list={skipped}
						/>
						{undoStatus}
						<DialogFooter>
							{undoButton}
							<Button
								disabled={save.isPending || undo.isPending}
								onClick={() => onClose(true)}
							>
								{germanCopy("Done", "Fertig")}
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
							name={germanCopy("Task action", "Aktion")}
							value={action}
							options={actions().filter((entry) => canEdit || entry.everyone)}
							onChange={(value) => {
								setAction(value as BulkAction);
								setDestination(undefined);
							}}
						/>
						{action === "project" ? (
							<BatchPicker
								name={germanCopy("Destination project", "Zielprojekt")}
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
									aria-label={germanCopy(
										"New due date",
										"Neues Fälligkeitsdatum",
									)}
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
										setDestination({
											value: "",
											label: germanCopy("No due date", "Ohne Fälligkeit"),
										})
									}
								>
									{germanCopy("Remove due date", "Fälligkeit entfernen")}
								</Button>
							</div>
						) : action === "priority" ? (
							<Picker
								name={germanCopy("New priority", "Neue Priorität")}
								value={destination?.value ?? ""}
								options={[
									{
										value: "",
										label: germanCopy("Choose priority", "Priorität wählen"),
									},
									...priorities(),
								]}
								onChange={(value) => choose(value, priorities())}
							/>
						) : action === "size" ? (
							<Picker
								name={germanCopy("New size label", "Neue Größe")}
								value={destination?.value ?? ""}
								options={[
									{
										value: "",
										label: germanCopy("Choose size", "Größe wählen"),
									},
									...sizes(),
								]}
								onChange={(value) => choose(value, sizes())}
							/>
						) : sourceOptions.length ? (
							<>
								<Picker
									name={germanCopy("Source work group", "Bisherige Gruppe")}
									value={groupSource}
									options={[
										{
											value: "",
											label: germanCopy(
												"Choose source work group",
												"Bisherige Gruppe wählen",
											),
										},
										...sourceOptions,
									]}
									onChange={(value) => {
										setSource(value);
										setDestination(undefined);
									}}
								/>
								<BatchPicker
									name={germanCopy("Destination work group", "Zielgruppe")}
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
								{germanCopy(
									"Owners and admins can also change the owner, size label, project or work group.",
									"Inhaber und Admins können auch Verantwortliche, Größe, Projekt und Aufgabengruppe ändern.",
								)}
							</Text>
						) : null}
						<Text role="label" aria-live="polite">
							{destination
								? germanCopy(
										`${changing.length} of ${tasks(items.length)} will change`,
										`${changing.length} von ${tasks(items.length)} werden geändert`,
									)
								: needed(action)}
							{unchanged
								? ` · ${unchanged} ${germanCopy("already set", "schon so")}`
								: ""}
							{skipped.length
								? ` · ${skipped.length} ${germanCopy("skipped", "übersprungen")}`
								: ""}
						</Text>
						<ul
							aria-label={germanCopy("Selected tasks", "Ausgewählte Aufgaben")}
							className="max-h-40 list-disc overflow-y-auto ps-5"
						>
							{changing.map((item) => (
								<li key={item.id} className="[overflow-wrap:anywhere]">
									{[
										item.title,
										projectName(item.projectId),
										item.disposition === "proposed"
											? germanCopy("Proposed", "Vorgeschlagen")
											: "",
										current(item),
									]
										.filter(Boolean)
										.join(" · ")}
								</li>
							))}
						</ul>
						{skipped.length ? (
							<Text>{germanCopy("Skipped:", "Übersprungen:")}</Text>
						) : null}
						<Failures
							name={germanCopy("Skipped tasks", "Übersprungene Aufgaben")}
							list={skipped}
						/>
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
								{germanCopy("Cancel", "Abbrechen")}
							</Button>
							<Button type="submit" disabled={!ready}>
								{germanCopy(
									`Change ${tasks(destination ? changing.length : items.length)}`,
									`${tasks(destination ? changing.length : items.length)} ändern`,
								)}
							</Button>
						</DialogFooter>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}
