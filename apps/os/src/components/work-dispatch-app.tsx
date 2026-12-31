import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WorkExecutor } from "@tedix/api-contract/schemas/work-execution";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { WorkDispatchConfig } from "@tedix/api-contract/schemas/os-session-apps";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { Input } from "@/components/kumo/input";
import { Textarea } from "@/components/kumo/textarea";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { focusWhenDropped } from "@/lib/focus-when-dropped";
import { LIVE_QUERY_META, POSTED_TASKS } from "@/lib/live-meta";
import { isLocalSession } from "@/lib/local-inference";
import { osQuery } from "@/lib/os-query-options";
import { sendKeys } from "@/lib/send-key";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { computer } from "@/lib/this-computer";
import { executorReference, localTediGap } from "@/lib/work-executor-reference";
import { OS_COPY } from "@/shared/os-copy";
import { CreditsLowNotice } from "./credits-low-notice";
import { WorkExecutorChoice } from "./work-executor-choice";
import { WorkExecutorSelect } from "./work-executor-select";

/** The pressed button goes away with the old status; stay on its task. */
const keepPlace = (id: string) =>
	focusWhenDropped(() => document.getElementById(`posted-task-${id}`));

/** Workspace app: task posting uses the same Work records and admission as every other surface. */
export function WorkDispatchApp({
	config: { projectId, choices },
}: {
	config: WorkDispatchConfig;
}) {
	const client = useQueryClient();
	const viewer = useQuery(userProfileQueryOptions());
	const [title, setTitle] = useState("");
	const [description, setDescription] = useState("");
	const [executor, setExecutor] = useState<WorkExecutor>(
		choices?.[0]?.executor ?? "human",
	);
	const local = isLocalSession();
	const isSelfTask = local && executor === "human";
	const onlyMe = choices?.length === 1 && choices[0]?.executor === "human";
	const items = useQuery({
		...osQuery.workItems.list.queryOptions({
			input: { projectId, ...POSTED_TASKS },
		}),
		meta: LIVE_QUERY_META,
	});
	const refreshTasks = () =>
		client.invalidateQueries({ queryKey: osQuery.workItems.key() });
	const accept = useMutation({
		mutationFn: (item: WorkItem) =>
			osApi.workItems.accept({
				id: item.id,
				expectedWorkItemVersion: item.version,
				acceptanceContract: {
					version: 1,
					doneLooksLike: item.title,
				},
			}),
		onSettled: refreshTasks,
	});
	const [sends] = useState(sendKeys);
	const create = useMutation({
		mutationFn: (selectedExecutor: WorkExecutor) => {
			if (!viewer.data?.id) throw new Error("Your profile is unavailable");
			return osApi.workItems.create(
				sends.keyed({
					title: title.trim(),
					description,
					executorReference: executorReference(selectedExecutor),
					projectId,
					accountableOwnerType: "user",
					accountableOwnerId: viewer.data.id,
				}),
			);
		},
		onSuccess: async (item, selectedExecutor) => {
			sends.saved();
			setTitle("");
			setDescription("");
			if (local && selectedExecutor === "human") {
				// Posting succeeded even if acceptance failed. Retry from the row.
				await accept.mutateAsync(item).catch(() => undefined);
			} else {
				await refreshTasks();
			}
		},
	});
	const complete = useMutation({
		mutationFn: (item: WorkItem) => osApi.workItems.complete({ id: item.id }),
		onSettled: refreshTasks,
	});
	return (
		<div className="grid gap-6">
			<form
				className="grid gap-3"
				onSubmit={(event) => {
					event.preventDefault();
					create.mutate(executor);
				}}
			>
				<Text as="h2" weight="semibold">
					Post a task
				</Text>
				<Input
					aria-label="Task"
					placeholder="What needs doing?"
					value={title}
					maxLength={500}
					onChange={(event) => setTitle(event.target.value)}
				/>
				<Textarea
					aria-label="Description"
					placeholder="Describe the result you want."
					value={description}
					maxLength={10000}
					onChange={(event) => setDescription(event.target.value)}
				/>
				<WorkExecutorSelect
					id="work-executor"
					value={executor}
					onChange={setExecutor}
					configured={choices}
					localAppsOptional={!choices}
				/>
				{executor === "tedi" ? (
					localTediGap() ? (
						<Text tone="secondary">{localTediGap()}</Text>
					) : (
						<CreditsLowNotice forTask />
					)
				) : null}
				<Button
					type="submit"
					disabled={
						!title.trim() ||
						create.isPending ||
						accept.isPending ||
						!viewer.data?.id
					}
				>
					Post task
				</Button>
				<Text tone="secondary">
					{isSelfTask
						? "Tasks for Me are ready when you post them. Mark them done in the list below."
						: "Accept a posted task to make it available to the person or agent you chose."}
					{local && ["claude-code", "codex", "opencode"].includes(executor)
						? " It works in this folder. The task and the files it reads go to the AI service that app uses."
						: null}
					{!local && !choices
						? ` Tedi runs in the cloud; a coding app needs a connected ${computer}.`
						: null}
				</Text>
				{create.isError ? (
					<Text tone="error">
						Could not post the task. Your text is kept here.
					</Text>
				) : null}
			</form>
			{items.isPending ? (
				<ListSkeleton rows={3} rowClassName="h-20" />
			) : items.isError ? (
				<LoadError
					title="Could not load posted tasks"
					error={items.error}
					onRetry={() => items.refetch()}
					retrying={items.isFetching}
				/>
			) : items.data.data.length === 0 ? (
				<Empty
					appearance="quiet"
					title="No tasks posted yet"
					description="Use the Post a task form above to add the first one."
				/>
			) : null}
			{(items.data?.data ?? []).map((item) => {
				const owned = item.accountableOwnerId === viewer.data?.id;
				const selfTask =
					local &&
					owned &&
					item.accountableOwnerType === "user" &&
					item.executorType === "human";
				const status =
					selfTask && item.disposition === "accepted"
						? "To do"
						: selfTask && item.disposition === "completed"
							? "Done"
							: OS_COPY.work.dispositions[item.disposition];
				return (
					<section
						key={item.id}
						id={`posted-task-${item.id}`}
						aria-labelledby={`posted-task-${item.id}-title`}
						tabIndex={-1}
						className="grid gap-3 border-t border-kumo-line pt-4"
					>
						<Text as="h3" id={`posted-task-${item.id}-title`} weight="semibold">
							{item.title}
						</Text>
						<Text>{item.description}</Text>
						<Text tone="secondary">{status}</Text>
						{selfTask && (onlyMe || item.disposition === "completed") ? null : (
							<WorkExecutorChoice item={item} choices={choices} />
						)}
						{item.disposition === "proposed" && owned ? (
							<Button
								disabled={accept.isPending}
								onClick={() =>
									accept.mutate(item, { onSettled: () => keepPlace(item.id) })
								}
							>
								{selfTask ? "Add to my list" : "Accept task"}
							</Button>
						) : null}
						{selfTask && item.disposition === "accepted" ? (
							<Button
								disabled={complete.isPending}
								onClick={() =>
									complete.mutate(item, {
										onSettled: () => keepPlace(item.id),
									})
								}
							>
								Mark done
							</Button>
						) : null}
						{accept.isError &&
						accept.variables?.id === item.id &&
						item.disposition === "proposed" ? (
							<Text tone="error">
								{selfTask
									? "Task posted, but it could not be made ready. Try adding it to your list again."
									: "Could not accept the task. It remains posted."}
							</Text>
						) : null}
						{complete.isError &&
						complete.variables?.id === item.id &&
						item.disposition === "accepted" ? (
							<Text tone="error">Could not mark the task done. Try again.</Text>
						) : null}
					</section>
				);
			})}
		</div>
	);
}
