import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	BuiltInWorkExecutorSchema,
	WorkExecutorSchema,
	workExecutorReference,
	type WorkExecutor,
} from "@tedix/api-contract/schemas/work-execution";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { WorkDispatchConfig } from "@tedix/api-contract/schemas/os-session-apps";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { ListSkeleton } from "@/components/list-skeleton";
import { Label } from "@/components/kumo/label";
import { Input } from "@/components/kumo/input";
import { Textarea } from "@/components/kumo/textarea";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { workItemReadinessQueryOptions } from "@/lib/query-options/work";
import { absoluteTime } from "@/lib/time";
import { workStatusDetail } from "@/lib/work-display";
import { OS_COPY } from "@/shared/os-copy";

export const WORK_EXECUTOR_LABELS: Record<WorkExecutor, string> = {
	human: "Human",
	tedi: "Tedi",
	codex: "Codex",
	cursor: "Cursor",
	antigravity: "Antigravity",
	opencode: "OpenCode",
	t3: "T3",
	"any-local": "Any local agent",
	devin: "Devin",
	"claude-code": "Claude Code",
};

export function workExecutorLabel(executor: WorkExecutor): string {
	return WORK_EXECUTOR_LABELS[executor] ?? executor;
}

type ExecutorChoices = WorkDispatchConfig["choices"];

function ExecutorChoice({
	value,
	onChange,
	disabled,
	id: providedId,
	configured,
}: {
	value: WorkExecutor | null;
	onChange: (value: WorkExecutor) => void;
	disabled?: boolean;
	id?: string;
	configured?: ExecutorChoices;
}) {
	const generatedId = useId();
	const id = providedId ?? generatedId;
	const labels = new Map<string, string>(
		configured?.map(({ executor, label }) => [executor, label]),
	);
	const choices: WorkExecutor[] = configured
		? configured.map(({ executor }) => executor)
		: [...BuiltInWorkExecutorSchema.options];
	if (value && !choices.includes(value)) choices.push(value);
	const items = Object.fromEntries(
		choices.map((executor) => [
			executor,
			labels.get(executor) ?? workExecutorLabel(executor),
		]),
	);
	return (
		<>
			<Label htmlFor={id}>Run with</Label>
			<Select
				value={value}
				items={items}
				onValueChange={(next) => onChange(WorkExecutorSchema.parse(next))}
				disabled={disabled}
			>
				<SelectTrigger id={id} aria-label="Run with">
					<SelectValue placeholder="Choose a person or agent" />
				</SelectTrigger>
				<SelectContent>
					{choices.map((executor) => (
						<SelectItem key={executor} value={executor}>
							{items[executor]}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</>
	);
}

const sessionHosts = ["codex", "claude-code", "devin"] as const;
type SessionHost = (typeof sessionHosts)[number];
const isSessionHost = (value: unknown): value is SessionHost =>
	sessionHosts.includes(value as SessionHost);

/** A run's state in plain words, never the stored enum names. */
export function workRunStateLabel(run: {
	runtimeState: string;
	outcome?: string | null;
}): string {
	switch (run.outcome) {
		case "succeeded":
			return "Succeeded";
		case "landed_unverified":
			return "Landed, not verified yet";
		case "waiting_on_user":
			return "Waiting on your answer";
		case "failed":
			return "Failed";
		case "cancelled":
			return "Stopped";
		case "expired":
			return "Stopped reporting";
	}
	switch (run.runtimeState) {
		case "queued":
			return "Queued";
		case "running":
			return "Running";
		case "waiting":
			return "Waiting";
		case "retrying":
			return "Retrying";
		default:
			return "Finished";
	}
}

export function WorkExecutorChoice({
	item,
	choices,
}: {
	item: WorkItem;
	choices?: ExecutorChoices;
}) {
	const client = useQueryClient();
	const viewer = useQuery(userProfileQueryOptions());
	const parsed = WorkExecutorSchema.safeParse(
		item.executorType === "external_agent"
			? item.executorId
			: (item.executorType ?? item.executorId),
	);
	const unassigned = item.executorType === null && item.executorId === null;
	const executor = parsed.success ? parsed.data : unassigned ? null : "human";
	const localExecutor = item.executorType
		? item.executorType === "external_agent"
		: executor !== null && !["human", "tedi"].includes(executor);
	const editable =
		item.accountableOwnerType === "user" &&
		viewer.data?.id === item.accountableOwnerId &&
		["proposed", "accepted"].includes(item.disposition);
	const canStart = editable && item.disposition === "accepted";
	const [starting, setStarting] = useState(false);
	const [host, setHost] = useState<SessionHost>("codex");
	const [brief, setBrief] = useState("");
	const hostId = useId();
	const attempts = useQuery({
		...osQuery.workItems.listAttempts.queryOptions({
			input: { id: item.id, limit: 1 },
		}),
		enabled: localExecutor || canStart,
		refetchInterval:
			localExecutor && item.disposition === "accepted" ? 10_000 : false,
	});
	const latest = attempts.data?.data[0];
	const queued =
		localExecutor &&
		item.disposition === "accepted" &&
		attempts.isSuccess &&
		!latest &&
		item.dispatchState === "ready";
	const readiness = useQuery({
		...workItemReadinessQueryOptions(item.id),
		enabled: starting || Boolean(queued),
		refetchInterval: queued ? 10_000 : false,
	});
	const active =
		latest &&
		["queued", "running", "waiting", "retrying"].includes(latest.runtimeState);
	const start = useMutation({
		mutationFn: () =>
			osApi.workItems.updateSpecification({
				id: item.id,
				expectedWorkItemVersion: item.version,
				executorReference: workExecutorReference(host),
				laneDispatch: { state: "ready" },
				...(brief === (item.description ?? "") ? {} : { description: brief }),
			}),
		onSuccess: async () => {
			setStarting(false);
			await client.invalidateQueries({
				queryKey: osQuery.workItems.key({ type: "query" }),
			});
		},
	});
	const update = useMutation({
		mutationFn: (value: WorkExecutor) =>
			osApi.workItems.updateSpecification({
				id: item.id,
				expectedWorkItemVersion: item.version,
				executorReference: workExecutorReference(value),
			}),
		onSuccess: () =>
			client.invalidateQueries({
				queryKey: osQuery.workItems.key({ type: "query" }),
			}),
	});
	const blocked = readiness.data && !readiness.data.ready;
	return (
		<div className="grid gap-2">
			<ExecutorChoice
				value={executor}
				onChange={(value) => update.mutate(value)}
				disabled={!editable || update.isPending}
				configured={choices}
			/>
			{item.disposition === "accepted" && unassigned ? (
				<Text tone="secondary">
					Choose who should do this task before it can start.
				</Text>
			) : null}
			{localExecutor || canStart ? (
				<>
					{canStart && !starting ? (
						<Button
							disabled={
								update.isPending ||
								attempts.isPending ||
								attempts.isError ||
								Boolean(active)
							}
							onClick={() => {
								setHost(isSessionHost(executor) ? executor : "codex");
								setBrief(item.description ?? "");
								setStarting(true);
							}}
						>
							Start session
						</Button>
					) : null}
					{canStart && starting ? (
						<form
							className="grid gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								start.mutate();
							}}
						>
							<Label htmlFor={hostId}>Host</Label>
							<Select
								value={host}
								items={WORK_EXECUTOR_LABELS}
								onValueChange={(next) => {
									if (isSessionHost(next)) setHost(next);
								}}
								disabled={start.isPending}
							>
								<SelectTrigger id={hostId} aria-label="Host">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{sessionHosts.map((value) => (
										<SelectItem key={value} value={value}>
											{WORK_EXECUTOR_LABELS[value]}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<Textarea
								aria-label="Brief"
								placeholder="What the session should do and how it proves it."
								value={brief}
								maxLength={10000}
								onChange={(event) => setBrief(event.target.value)}
							/>
							<Text tone="secondary">
								The brief becomes the task description. A connected Mac starts a
								fresh session when it has capacity.
							</Text>
							{readiness.data?.ready ? (
								<Text tone="secondary">Ready to start.</Text>
							) : null}
							{blocked
								? readiness.data?.reasons.map((reason, index) => (
										<Text key={`${reason.code}:${index}`} tone="error">
											{workStatusDetail(reason.detail)}
										</Text>
									))
								: null}
							{readiness.isError ? (
								<Text tone="error">
									Readiness is unavailable. The session still checks it before
									it starts.
								</Text>
							) : null}
							<div className="flex gap-2">
								<Button
									type="submit"
									disabled={
										start.isPending ||
										readiness.isPending ||
										Boolean(blocked) ||
										Boolean(active) ||
										!brief.trim()
									}
								>
									Start {WORK_EXECUTOR_LABELS[host]} session
								</Button>
								<Button
									type="button"
									variant="secondary"
									disabled={start.isPending}
									onClick={() => setStarting(false)}
								>
									Cancel
								</Button>
							</div>
						</form>
					) : null}
					{latest ? (
						<>
							<Text tone="secondary">
								Latest run: {workRunStateLabel(latest)}
								{latest.heartbeatAt
									? ` · Last update ${absoluteTime(latest.heartbeatAt)}`
									: ""}
							</Text>
							{latest.summary ? (
								<Text className="whitespace-pre-wrap">{latest.summary}</Text>
							) : null}
						</>
					) : queued && executor ? (
						<div className="grid gap-2">
							<Text tone="secondary">
								Queued for {workExecutorLabel(executor)}.
							</Text>
							{!starting && readiness.data && !readiness.isError
								? readiness.data.reasons.map((reason, index) => (
										<Text key={`${reason.code}:${index}`} tone="secondary">
											{workStatusDetail(reason.detail)}
										</Text>
									))
								: null}
							{!starting && readiness.isPending ? (
								<Skeleton
									role="status"
									aria-label="Loading waiting reason"
									className="h-5 w-48 max-w-full"
								/>
							) : null}
							{!starting && readiness.isError ? (
								<LoadError
									title="Waiting reason is unavailable."
									onRetry={() => readiness.refetch()}
									retrying={readiness.isFetching}
								/>
							) : null}
						</div>
					) : attempts.isPending ? (
						<Skeleton
							role="status"
							aria-label="Checking session status"
							className="h-5 w-48 max-w-full"
						/>
					) : null}
					{attempts.isError ? (
						<LoadError
							title="Session status is unavailable."
							onRetry={() => attempts.refetch()}
							retrying={attempts.isFetching}
						/>
					) : null}
					{start.isError ? (
						<Text tone="error">
							Could not start the session. Your brief is kept here.
						</Text>
					) : null}
				</>
			) : null}
			{update.isError ? (
				<Text tone="error">
					Could not save who should do this task. Refresh and retry.
				</Text>
			) : null}
		</div>
	);
}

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
	const items = useQuery(
		osQuery.workItems.list.queryOptions({
			input: { projectId, limit: 50, offset: 0 },
		}),
	);
	const create = useMutation({
		mutationFn: () => {
			if (!viewer.data?.id) throw new Error("Your profile is unavailable");
			return osApi.workItems.create({
				title: title.trim(),
				description,
				executorReference: workExecutorReference(executor),
				projectId,
				accountableOwnerType: "user",
				accountableOwnerId: viewer.data.id,
			});
		},
		onSuccess: async () => {
			setTitle("");
			setDescription("");
			await client.invalidateQueries({
				queryKey: osQuery.workItems.key({ type: "query" }),
			});
		},
	});
	const accept = useMutation({
		mutationFn: (item: WorkItem) =>
			osApi.workItems.accept({
				id: item.id,
				acceptanceContract: {
					version: 1,
					doneLooksLike: item.title,
				},
			}),
		onSuccess: () =>
			client.invalidateQueries({
				queryKey: osQuery.workItems.key({ type: "query" }),
			}),
	});
	return (
		<div className="grid gap-6">
			<form
				className="grid gap-3"
				onSubmit={(event) => {
					event.preventDefault();
					create.mutate();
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
				<ExecutorChoice
					id="work-executor"
					value={executor}
					onChange={setExecutor}
					configured={choices}
				/>
				<Button
					type="submit"
					disabled={!title.trim() || create.isPending || !viewer.data?.id}
				>
					Post task
				</Button>
				<Text tone="secondary">
					Accept a posted task to make it available to the person or agent you
					chose. Codex and Claude Code start when a connected Mac has capacity.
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
			{(items.data?.data ?? []).map((item) => (
				<section
					key={item.id}
					className="grid gap-3 border-t border-kumo-line pt-4"
				>
					<Text as="h3" weight="semibold">
						{item.title}
					</Text>
					<Text>{item.description}</Text>
					<Text tone="secondary">
						{OS_COPY.work.dispositions[item.disposition]}
					</Text>
					<WorkExecutorChoice item={item} choices={choices} />
					{item.disposition === "proposed" &&
					item.accountableOwnerId === viewer.data?.id ? (
						<Button
							disabled={accept.isPending}
							onClick={() => accept.mutate(item)}
						>
							Accept task
						</Button>
					) : null}
				</section>
			))}
			{accept.isError ? (
				<Text tone="error">Could not accept the task. It remains posted.</Text>
			) : null}
		</div>
	);
}
