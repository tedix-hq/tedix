import { LIVE_QUERY_META } from "@/lib/live-meta";
import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	WorkExecutorSchema,
	workExecutorReference,
	type WorkExecutor,
} from "@tedix/api-contract/schemas/work-execution";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { WorkDispatchConfig } from "@tedix/api-contract/schemas/os-session-apps";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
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
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { thisComputer } from "@/lib/this-computer";
import { absoluteTime } from "@/lib/time";
import { workStatusDetail } from "@/lib/work-display";
import {
	WORK_EXECUTOR_LABELS,
	workExecutorAgents,
	workExecutorLabel,
} from "@tedix/api-contract/utils/work-executor-label";
import { reporting } from "./host-agent-updates";
import { workRunStateLabel } from "./work-executor-labels";
import { WorkExecutorSelect } from "./work-executor-select";

const sessionHosts = ["codex", "claude-code", "devin"] as const;
type SessionHost = (typeof sessionHosts)[number];
const isSessionHost = (value: unknown): value is SessionHost =>
	sessionHosts.includes(value as SessionHost);

export function WorkExecutorChoice({
	item,
	choices,
}: {
	item: WorkItem;
	choices?: WorkDispatchConfig["choices"];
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
		meta: LIVE_QUERY_META,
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
		meta: LIVE_QUERY_META,
	});
	const health = useQuery({
		...dispatcherHealthQueryOptions(),
		enabled: starting || Boolean(queued),
		meta: LIVE_QUERY_META,
	});
	const wanted = starting ? host : executor;
	const noComputer =
		health.data !== undefined &&
		wanted !== null &&
		wanted !== "local-model" &&
		!reporting(health.data.data, Date.now()).some(
			(report) =>
				report.running &&
				report.executor !== "supervisor" &&
				(wanted === "any-local" ||
					report.executor === "any-local" ||
					report.executor === wanted),
		);
	const noComputerNote =
		noComputer && wanted !== null ? (
			<div className="grid justify-items-start gap-2">
				<Text tone="secondary">
					No computer that runs {workExecutorAgents(wanted)} is online. The task
					waits until one connects.
				</Text>
				{/* In the Mac app this address opens Settings > Agents. */}
				<Link href="/install">
					{thisComputer() === "other"
						? "Set up this computer"
						: "Run tasks on this Mac"}
				</Link>
			</div>
		) : null;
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
				queryKey: osQuery.workItems.key(),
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
				queryKey: osQuery.workItems.key(),
			}),
	});
	const blocked = readiness.data && !readiness.data.ready;
	return (
		<div className="grid gap-2">
			<WorkExecutorSelect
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
							{noComputerNote ??
								(readiness.data?.ready ? (
									<Text tone="secondary">Ready to start.</Text>
								) : null)}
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
								{executor === "local-model" && latest.outcome === "succeeded"
									? "Local model replied. Check the answer before using it."
									: `Latest run: ${workRunStateLabel(latest)}`}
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
								Queued for{" "}
								{executor === "local-model"
									? "the local model"
									: workExecutorLabel(executor)}
								.
							</Text>
							{starting ? null : noComputerNote}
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
