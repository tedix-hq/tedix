import { LIVE_QUERY_META } from "@/lib/live-meta";
import {
	isWorkCreditStop,
	workPlanStop,
} from "@tedix/api-contract/utils/work-credit-stop";
import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	WorkExecutorSchema,
	laneDispatchModelRequirement,
	workExecutorReference,
	type WorkExecutor,
} from "@tedix/api-contract/schemas/work-execution";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { WorkDispatchConfig } from "@tedix/api-contract/schemas/os-session-apps";
import type { WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import {
	Alert,
	AlertTitle,
	AlertDescription,
	LoadError,
} from "@/components/kumo/alert";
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
import { isLocalSession } from "@/lib/local-inference";
import { errorMessage } from "@/lib/orpc-error";
import {
	operationalContextQueryOptions,
	userProfileQueryOptions,
} from "@/lib/query-options/admin";
import { workItemReadinessQueryOptions } from "@/lib/query-options/work";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { thisComputer, computer } from "@/lib/this-computer";
import { absoluteTime } from "@/lib/time";
import { nobodyChosen, workStatusDetail, workTediId } from "@/lib/work-display";
import {
	WORK_EXECUTOR_LABELS,
	workExecutorAgents,
	workExecutorLabel,
} from "@tedix/api-contract/utils/work-executor-label";
import { routingHoldPrefix } from "@tedix/api-contract/utils/work-usage-hold";
import { ChatMarkdown } from "./chat-markdown";
import { CreditsLowNotice } from "./credits-low-notice";
import { reporting } from "./host-agent-updates";
import {
	TaskTediChoice,
	taskTediLabel,
	useTaskTedis,
} from "./task-tedi-choice";
import { workRunStateLabel } from "./work-executor-labels";
import { executorReference, localTediGap } from "@/lib/work-executor-reference";
import { WorkExecutorSelect } from "./work-executor-select";
import { WorkWaitReason } from "./work-item-status";

const sessionHosts = ["codex", "claude-code", "devin"] as const;
type SessionHost = (typeof sessionHosts)[number];
const isSessionHost = (value: unknown): value is SessionHost =>
	sessionHosts.includes(value as SessionHost);

export function WorkExecutorChoice({
	item,
	choices,
	comments,
	waitShown = false,
}: {
	item: WorkItem;
	/** The page already says why this task has not started. */
	waitShown?: boolean;
	comments?: readonly WorkItemComment[];
	choices?: WorkDispatchConfig["choices"];
}) {
	const client = useQueryClient();
	const viewer = useQuery(userProfileQueryOptions());
	const context = useQuery(operationalContextQueryOptions());
	const authority = context.data?.authority;
	const unassigned = nobodyChosen(item);
	const isCheck = item.metadata?.reviewStep === "check";
	const parsed = WorkExecutorSchema.safeParse(
		unassigned
			? null
			: item.executorType === "external_agent"
				? item.executorId
				: item.executorType,
	);
	const executor =
		parsed.success && (parsed.data !== "human" || item.executorType === "human")
			? parsed.data
			: null;
	const localExecutor = item.executorType === "external_agent" && !unassigned;
	const open =
		item.disposition === "proposed" || item.disposition === "accepted";
	const editable =
		open &&
		authority?.authType === "user" &&
		(authority.role === "owner" || authority.role === "admin");
	const assignmentHelpId = useId();
	const assignmentHelp =
		open && !editable
			? context.isPending
				? "Checking who can change this assignment…"
				: context.isError
					? "Tedix couldn’t check who can change this assignment. Reload to try again."
					: "Only an organization owner or admin can change who does a posted task."
			: null;
	// An app that lists its own choices offers only the hosts among them.
	const hosts = sessionHosts.filter(
		(value) => !choices || choices.some((choice) => choice.executor === value),
	);
	const canStart =
		editable &&
		!isLocalSession() &&
		item.disposition === "accepted" &&
		item.accountableOwnerType === "user" &&
		viewer.data?.id === item.accountableOwnerId &&
		localExecutor &&
		hosts.length > 0;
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
		// The Mac app itself starts the tasks of a folder on this Mac.
		!isLocalSession() &&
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
	const active =
		latest &&
		["queued", "running", "waiting", "retrying"].includes(latest.runtimeState);
	const canRunAgain =
		isLocalSession() &&
		editable &&
		localExecutor &&
		item.disposition === "accepted" &&
		latest !== undefined &&
		!active;
	const start = useMutation({
		mutationFn: () =>
			osApi.workItems.updateSpecification({
				id: item.id,
				expectedWorkItemVersion: item.version,
				executorReference: workExecutorReference(host),
				laneDispatch: { state: "ready" },
				...(isCheck || brief === (item.description ?? "")
					? {}
					: { description: brief }),
			}),
		onSuccess: async () => {
			setStarting(false);
			await client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			});
		},
	});
	const update = useMutation({
		mutationKey: [
			...osQuery.workItems.updateSpecification.mutationKey(),
			item.id,
		],
		mutationFn: (value: WorkExecutor | { tediId: string }) =>
			osApi.workItems.updateSpecification({
				id: item.id,
				expectedWorkItemVersion: item.version,
				executorReference:
					typeof value === "object"
						? executorReference("tedi", value.tediId)
						: executorReference(value),
				// A task that was stopped is on hold until someone starts it again.
				...(isLocalSession() &&
				item.disposition === "accepted" &&
				value !== "human"
					? { laneDispatch: { state: "ready" as const } }
					: {}),
			}),
		onSuccess: () =>
			client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			}),
	});
	const blocked = readiness.data && !readiness.data.ready;
	const required = Boolean(
		item.metadata?.requiredExecutor ||
		item.metadata?.executorRequirement ||
		laneDispatchModelRequirement(item.metadata?.laneDispatch) ||
		(Array.isArray(item.metadata?.tags) &&
			item.metadata.tags.some(
				(tag) => typeof tag === "string" && tag.startsWith("requires:"),
			)),
	);
	const locked =
		localExecutor &&
		executor &&
		executor !== "any-local" &&
		// On this Mac the person picks one app; there is no other to switch to.
		!isLocalSession() &&
		(item.metadata?.onlyExecutor === true || required);
	const prefix = `${routingHoldPrefix(item.version)} `;
	const hold =
		queued &&
		comments?.findLast(
			(comment) =>
				comment.authorType !== "imported" && comment.body.startsWith(prefix),
		);
	const otherTools =
		locked && queued && health.data
			? [
					...new Set(
						reporting(health.data.data, Date.now())
							.filter(
								(report) =>
									report.running &&
									!["supervisor", "any-local", executor].includes(
										report.executor,
									),
							)
							.map((report) => workExecutorAgents(report.executor)),
					),
				]
			: [];
	const canSwitch =
		editable &&
		(!choices || choices.some((choice) => choice.executor === "any-local")) &&
		!required;
	const offerTedi =
		!isCheck &&
		editable &&
		!locked &&
		!required &&
		(!choices || choices.some((choice) => choice.executor === "tedi"));
	const tediName = taskTediLabel(
		useTaskTedis(offerTedi && noComputer).data,
		null,
		true,
	);
	const noComputerNote =
		noComputer && wanted !== null ? (
			<div className="grid justify-items-start gap-2">
				<Text tone="secondary">
					This task is waiting for a computer with {workExecutorAgents(wanted)}.
					Open Tedix on a computer you’ve already set up, or set up this one.
				</Text>
				{/* In the Mac app this address opens Settings > Agents. */}
				<Link href="/install">
					{thisComputer() === "other"
						? "Set up this computer"
						: `Set up this ${computer}`}
				</Link>
				{offerTedi ? (
					<>
						<Text tone="secondary">
							No computer set up? {tediName} can do this in the cloud. It uses
							your credits.
						</Text>
						<Button
							type="button"
							variant="secondary"
							disabled={update.isPending || start.isPending || Boolean(active)}
							onClick={() => {
								setStarting(false);
								update.mutate("tedi");
							}}
						>
							Give it to {tediName}
						</Button>
					</>
				) : null}
			</div>
		) : null;
	return (
		<div className="grid gap-2">
			{executor &&
			(hold || (locked && (queued || item.disposition === "proposed"))) ? (
				<Alert variant={hold || noComputer ? "warning" : "info"}>
					<AlertTitle>
						{locked
							? `Only ${workExecutorLabel(executor)} can take this task`
							: "Waiting for an available agent"}
					</AlertTitle>
					<AlertDescription>
						{hold ? (
							<p>
								Task comment from {absoluteTime(hold.createdAt)} —{" "}
								{hold.body.slice(prefix.length).split(" Routing will ")[0]}
							</p>
						) : null}
						{locked ? (
							<p>
								Tedix can’t switch agents automatically.{" "}
								{canSwitch
									? "Choose “Any local agent” below to allow switching. Only do this if another agent may handle this task."
									: "The owner can review the assignment."}
							</p>
						) : null}
						{otherTools.length ? (
							<p>
								Other agents online: {otherTools.join(", ")}. Each still needs
								the right access, tools and available usage.
							</p>
						) : null}
					</AlertDescription>
				</Alert>
			) : null}
			<WorkExecutorSelect
				value={executor}
				tediId={workTediId(item)}
				onChange={(value) => update.mutate(value)}
				disabled={!editable || update.isPending || start.isPending}
				describedBy={assignmentHelp ? assignmentHelpId : undefined}
				configured={choices}
				allowTedi={!isCheck}
				localAppsOptional={!choices}
			/>
			{item.disposition === "proposed" &&
			item.executorType === "tedi" &&
			editable &&
			!isLocalSession() ? (
				<TaskTediChoice
					tediId={workTediId(item)}
					disabled={update.isPending || start.isPending}
					onChange={(tediId) => update.mutate({ tediId })}
				/>
			) : null}
			{open && editable && item.executorId === "human" ? (
				<Text tone="secondary">
					The person under Owner does this task. Change the owner to give it to
					someone else.
				</Text>
			) : null}
			{item.disposition === "proposed" &&
			item.executorType === "tedi" &&
			executor === "tedi" ? (
				<CreditsLowNotice forTask />
			) : null}
			{assignmentHelp ? (
				<Text id={assignmentHelpId} tone="secondary">
					{assignmentHelp}
				</Text>
			) : null}
			{update.isError ? (
				<Alert variant="destructive" role="alert">
					<AlertTitle>Couldn’t save the assignment</AlertTitle>
					<AlertDescription>
						{errorMessage(update.error, "Reload the task and try again.")}
					</AlertDescription>
				</Alert>
			) : null}
			{open && unassigned && item.dispatchState !== "held" ? (
				<Text tone="secondary">
					{item.metadata?.stewardStarts === true
						? "The tedi that looks after these tasks does this one. It starts within about 10 minutes of accepting, and its answer appears under Activity."
						: isLocalSession()
							? "Nobody is chosen yet, so the task waits for you to choose."
							: "Nobody is chosen yet. If it stays like this, the task waits for an agent on a connected computer."}
				</Text>
			) : null}
			{localExecutor || canStart ? (
				<>
					{canRunAgain && executor ? (
						<Button
							disabled={update.isPending}
							onClick={() => update.mutate(executor)}
						>
							Start again
						</Button>
					) : null}
					{canStart && !starting ? (
						<Button
							disabled={
								update.isPending ||
								attempts.isPending ||
								attempts.isError ||
								Boolean(active)
							}
							onClick={() => {
								setHost(hosts.find((value) => value === executor) ?? hosts[0]!);
								setBrief(item.description ?? "");
								setStarting(true);
							}}
						>
							Set up task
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
							<Label htmlFor={hostId}>Which app should do this?</Label>
							<Select
								value={host}
								items={WORK_EXECUTOR_LABELS}
								onValueChange={(next) => {
									if (isSessionHost(next)) setHost(next);
								}}
								disabled={start.isPending}
							>
								<SelectTrigger
									id={hostId}
									aria-label="Which app should do this?"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{hosts.map((value) => (
										<SelectItem key={value} value={value}>
											{WORK_EXECUTOR_LABELS[value]}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							{!isCheck && (
								<>
									<Textarea
										aria-label="Task instructions"
										placeholder="What should the app do? How should it check the result?"
										value={brief}
										maxLength={10000}
										onChange={(event) => setBrief(event.target.value)}
									/>
									<Text tone="secondary">
										These instructions replace the task description. Work starts
										when a connected {computer} is available.
									</Text>
								</>
							)}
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
									Tedix couldn’t check whether this task can start. It will
									check again before starting.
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
									Send to {WORK_EXECUTOR_LABELS[host]}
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
							{latest.summary &&
							!isWorkCreditStop(latest) &&
							!workPlanStop(latest) ? (
								<ChatMarkdown content={latest.summary} preserveLineBreaks />
							) : null}
						</>
					) : queued && executor ? (
						<div className="grid gap-2">
							{/* A computer cannot help while something else holds the task. */}
							{blocked ? (
								starting || waitShown ? null : (
									<WorkWaitReason check={readiness.data} />
								)
							) : starting ? null : (
								((executor === "tedi" && localTediGap() ? (
									<Text tone="secondary">{localTediGap()}</Text>
								) : null) ??
								noComputerNote ?? (
									<Text tone="secondary">
										Queued for{" "}
										{executor === "local-model"
											? "the local model"
											: executor === "any-local"
												? "any local agent"
												: workExecutorLabel(executor)}
										.
									</Text>
								))
							)}
							{!starting && readiness.isPending ? (
								<Skeleton
									role="status"
									aria-label="Checking why this task is waiting"
									className="h-5 w-48 max-w-full"
								/>
							) : null}
							{!starting && readiness.isError ? (
								<LoadError
									title="Couldn’t check why this task is waiting."
									onRetry={() => readiness.refetch()}
									retrying={readiness.isFetching}
								/>
							) : null}
						</div>
					) : attempts.isPending ? (
						<Skeleton
							role="status"
							aria-label="Checking task status"
							className="h-5 w-48 max-w-full"
						/>
					) : null}
					{attempts.isError ? (
						<LoadError
							title="Couldn’t check task status."
							onRetry={() => attempts.refetch()}
							retrying={attempts.isFetching}
						/>
					) : null}
					{start.isError ? (
						<Text tone="error">
							Couldn’t send the task. Your instructions are still here.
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
