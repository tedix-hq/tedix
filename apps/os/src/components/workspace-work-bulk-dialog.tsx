import type { WorkItemListRowSchema } from "@tedix/api-contract/schemas/work-item-list-result";
import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import type { z } from "zod";
import { Button } from "@/components/kumo/button";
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
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { projectListPagesQueryOptions } from "@/lib/query-options/projects";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { usePrincipalOptions } from "./work-form-pickers";
import { Picker } from "./workspace-work-pickers";

type Task = z.infer<typeof WorkItemListRowSchema>;
const ACTIONS = [
	{ value: "project", label: "Move to project" },
	{ value: "group", label: "Move to work group" },
	{ value: "owner", label: "Assign human owner" },
] as const;
type Action = (typeof ACTIONS)[number]["value"];

type Batch = {
	action: Action;
	destination: { value: string; label: string };
	source: string;
	items: Task[];
};

async function applyBatch({ action, destination, source, items }: Batch) {
	const failures: { id: string; title: string; message: string }[] = [];
	for (const item of items) {
		let failure = "The change could not be confirmed.";
		try {
			const version = { id: item.id, expectedWorkItemVersion: item.version };
			if (action === "owner") {
				if (
					item.accountableOwnerType === "user" &&
					item.accountableOwnerId === destination.value
				)
					continue;
				await osApi.workItems.updateSpecification({
					...version,
					accountableOwnerType: "user",
					accountableOwnerId: destination.value,
				});
			} else if (action === "project") {
				if (item.projectId === destination.value) continue;
				await osApi.workItems.updateSpecification({
					...version,
					projectId: destination.value,
				});
			} else {
				const previous = source === "current" ? item.epics?.[0]?.id : source;
				const { workItem, epics } = await osApi.workItems.getById({
					id: item.id,
				});
				const memberships = new Set(epics.map((group) => group.id));
				if (
					workItem.version !== item.version ||
					memberships.size !== (item.epics?.length ?? 0) ||
					item.epics?.some((group) => !memberships.has(group.id))
				) {
					throw new Error(
						"The task or its groups changed. Select it again to review the latest details.",
					);
				}
				if (!memberships.has(destination.value)) {
					await osApi.workItems.attachCaseWorkItem({
						caseId: destination.value,
						workItemId: item.id,
					});
				}
				if (previous && previous !== destination.value) {
					failure = `Task is in ${destination.label}. Removing it from the previous group could not be confirmed.`;
					await osApi.workItems.detachCaseWorkItem({
						caseId: previous,
						workItemId: item.id,
					});
				}
			}
		} catch (error) {
			failures.push({
				id: item.id,
				title: item.title,
				message: [failure, errorMessage(error, "")].filter(Boolean).join(" "),
			});
		}
	}
	return failures;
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
	options: Batch["destination"][];
	onChange: (option: Batch["destination"] | undefined) => void;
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
	items: visibleSelection,
	projectName,
	onClose,
}: {
	items: Task[];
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
	const [action, setAction] = useState<Action>("project");
	const [destination, setDestination] = useState<Batch["destination"]>();
	const [source, setSource] = useState("");
	const commonGroups = (items[0]?.epics ?? []).filter(({ id }) =>
		items.every((item) => item.epics?.some((group) => group.id === id)),
	);
	const simpleMembership = items.every(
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
	const save = useMutation({
		mutationFn: applyBatch,
		onSuccess: () =>
			client.invalidateQueries({ queryKey: osQuery.workItems.key() }),
	});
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
	const finished = items.some(
		(item) =>
			item.disposition === "completed" || item.disposition === "cancelled",
	);
	const unavailable = context.isPending
		? "Checking permissions…"
		: !canEdit
			? "Moving tasks or assigning an owner requires an organization owner or admin."
			: selectionChanged
				? "The selection changed. Close this window and review the tasks still in this view."
				: finished
					? "Deselect completed or cancelled tasks to continue."
					: action === "group" && sourceOptions.length === 0
						? "Select tasks that share a source group, or tasks in at most one group each."
						: "";
	const count = save.variables?.items.length ?? items.length;
	const taskCount = `${count} ${count === 1 ? "task" : "tasks"}`;
	const currentAction = ACTIONS.find(({ value }) => value === action)?.label;
	const applied = save.data ? count - save.data.length : 0;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !save.isPending) onClose(!!save.variables);
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Move or assign {taskCount}</DialogTitle>
					<DialogDescription>
						{save.variables
							? `${currentAction} · ${save.variables.destination.label}`
							: "Review the selected tasks and choose a destination."}
					</DialogDescription>
				</DialogHeader>
				{save.variables ? (
					<>
						<p role="status">
							{save.isPending
								? `Updating ${taskCount}…`
								: `${applied} of ${taskCount} updated or already at the destination.`}
						</p>
						{save.data?.length ? (
							<ul
								aria-label="Task updates that did not finish"
								className="max-h-48 list-disc overflow-y-auto ps-5"
							>
								{save.data.map(({ id, title, message }) => (
									<li key={id}>
										<strong>{title}</strong> · {message}
									</li>
								))}
							</ul>
						) : null}
						<DialogFooter>
							<Button disabled={save.isPending} onClick={() => onClose(true)}>
								Done
							</Button>
						</DialogFooter>
					</>
				) : (
					<form
						className="grid gap-3"
						onSubmit={(event) => {
							event.preventDefault();
							if (
								unavailable ||
								!destination ||
								(action === "group" && !groupSource) ||
								save.isPending
							)
								return;
							save.mutate({ action, destination, source: groupSource, items });
						}}
					>
						<ul
							aria-label="Selected tasks"
							className="max-h-40 list-disc overflow-y-auto ps-5"
						>
							{items.map((item) => (
								<li key={item.id}>
									{item.title} · {projectName(item.projectId)}
									{item.disposition === "proposed" ? " · Proposed" : ""}
									{action === "group" && item.epics?.length
										? ` · ${item.epics.map((group) => group.title).join(", ")}`
										: ""}
								</li>
							))}
						</ul>
						{canEdit && !finished && items.length ? (
							<>
								<Picker
									name="Task action"
									value={action}
									options={[...ACTIONS]}
									onChange={(value) => {
										setAction(value as Action);
										setDestination(undefined);
									}}
								/>
								{action === "project" ? (
									<BatchPicker
										name="Destination project"
										options={(projects.data?.pages ?? [])
											.flatMap((page) => page.data)
											.filter((project) =>
												items.some((item) => item.projectId !== project.id),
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
														items.some(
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
							</>
						) : null}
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
							<Button
								type="submit"
								disabled={
									!!unavailable ||
									!destination ||
									(action === "group" && !groupSource)
								}
							>
								{destination
									? `${action === "owner" ? "Assign" : "Move"} ${taskCount} to ${destination.label}`
									: currentAction}
							</Button>
						</DialogFooter>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}
