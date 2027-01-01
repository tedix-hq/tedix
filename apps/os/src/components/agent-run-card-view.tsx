import { WorkActorDirectoryContext } from "./work-actor-avatar";
import { resolveWorkActor, workActorReference } from "@/lib/work-actor";
import { EntityAvatar } from "@/shared/entity-avatar";
import { HarnessMark } from "@/assets/harness-marks";
import { CaretRight, Check, Robot, Warning } from "@phosphor-icons/react";
import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";
import {
	type ComponentType,
	type MouseEvent,
	type ReactNode,
	useId,
	useContext,
	useMemo,
	useRef,
	useState,
} from "react";
import { Button, buttonVariants } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { attemptModel, attemptUsageSoFar } from "@/lib/work-dashboard-metrics";
import { QuestionChoices } from "@/components/chat-question";
import { ChatCard } from "@/components/workspace-chat-card";
import { attemptCommits } from "@/components/work-attempt-commits";
import {
	type WorkRunAttempt,
	isWorkRunProse,
	WorkRunEntryRow,
	WorkRunResult,
	workRunEntries,
	workRunPlainText,
	workRunStatus,
	WorkRunStopConfirm,
} from "@/components/work-item-run";
import type { AgentRunRef } from "@/lib/agent-run-result";
import { useOsFormattingPreferences } from "@/lib/format";
import { errorMessage, isAuthorizationError } from "@/lib/orpc-error";
import { absoluteTime, formatDurationBetween } from "@/lib/time";
import { useNow } from "@/lib/use-now";
import { cn } from "@/lib/utils";
import { STEP_LABEL } from "@/lib/work-step-label";
import { OS_COPY } from "@/shared/os-copy";

/** Steps shown before "Show all": the newest ones. */
const COMPACT_STEPS = 8;
const PROGRESS_STEPS = new Set([
	"message",
	"command",
	"tool",
	"file_change",
	"question",
	"error",
]);

type RunMessage = {
	body: string;
	attemptId: string;
	interrupt: boolean;
	clientRequestId: string;
};

/** Model, time taken, tokens and estimated cost of a finished run. */
function finishedRunFacts(attempt: WorkRunAttempt | undefined): string | null {
	if (!attempt?.finishedAt) return null;
	const metadata = attempt.metadata ?? {};
	const parts = [
		attemptModel(metadata),
		formatDurationBetween(attempt.startedAt, attempt.finishedAt),
		attemptUsageSoFar(metadata),
	].filter(Boolean);
	return parts.length ? parts.join(" · ") : null;
}

export type AgentRunTaskLinkProps = {
	to: "/work/items/$workItemId";
	params: { workItemId: string };
	className?: string;
	children?: ReactNode;
	onClick?: (event: MouseEvent) => void;
};
const DefaultTaskLink: ComponentType<AgentRunTaskLinkProps> = OsRouterLink;

function executorLabel(executor: string): string | null {
	const labels: Record<string, string> = OS_COPY.feed.actors;
	return Object.hasOwn(labels, executor) ? (labels[executor] ?? null) : null;
}

/**
 * Shows a linked task's run in the chat and scopes each control to its Attempt.
 */
export function AgentRunCardView({
	agentRun,
	run,
	failed = false,
	readDenied = false,
	stale = false,
	targetChanged = false,
	attempt,
	viewerId,
	ownMessageIds,
	answering = false,
	onInterrupt,
	onStop,
	stopping = false,
	stopError,
	permissionHold,
	children,
	onOpenTask,
	actions,
	LinkComponent = DefaultTaskLink,
}: {
	agentRun: AgentRunRef;
	/** Missing while the first read is under way. */
	run?: ListWorkAttemptStepsResult;
	/** The run could not be read. */
	failed?: boolean;
	readDenied?: boolean;
	stale?: boolean;
	targetChanged?: boolean;
	attempt?: WorkRunAttempt;
	viewerId?: string;
	ownMessageIds?: ReadonlySet<string>;
	answering?: boolean;
	onInterrupt?: (input: RunMessage) => Promise<unknown>;
	onStop?: (attemptId: string) => Promise<unknown>;
	stopping?: boolean;
	stopError?: unknown;
	permissionHold?: string;
	children?: ReactNode;
	/** Takes a plain click on "View progress", to show the run beside the chat. */
	onOpenTask?: (event: MouseEvent) => void;
	/** More links after "View progress". */
	actions?: ReactNode;
	LinkComponent?: ComponentType<AgentRunTaskLinkProps>;
}) {
	useOsFormattingPreferences();
	const [showCommits, setShowCommits] = useState(false);
	const [showAll, setShowAll] = useState(false);
	const [stopTarget, setStopTarget] = useState<string>();
	const [sentStop, setSentStop] = useState<string>();
	const [stopPending, setStopPending] = useState(false);
	const [compose, setCompose] = useState<{
		attemptId: string;
		interrupt: boolean;
	}>();
	const [draft, setDraft] = useState("");
	const [sendError, setSendError] = useState<string>();
	const [sending, setSending] = useState(false);
	const [sent, setSent] = useState<RunMessage>();
	const lastRequest = useRef<RunMessage | undefined>(undefined);
	const writeInFlight = useRef(false);
	const followUpTrigger = useRef<HTMLButtonElement>(null);
	const interruptTrigger = useRef<HTMLButtonElement>(null);
	const fieldId = useId();
	const attemptId = run?.attemptId;
	const waiting = run?.attemptId === null;
	const steps = run?.steps;
	const latestStep = steps?.at(-1);
	const finished = latestStep?.kind === "finished";
	const outcome = attempt?.outcome;
	// The runner can publish its final step before the Attempt is settled.
	const live = Boolean(run?.live && !outcome && !finished);
	const messages = run?.messages;
	const launch = steps?.findLast((step) => step.kind === "started");
	const progress = steps?.findLast(
		(step) => PROGRESS_STEPS.has(step.kind) && step.text.trim(),
	);
	const hasExecution = Boolean(launch || progress);
	const now = useNow(live && hasExecution, 1_000);
	const entries = useMemo(
		() =>
			workRunEntries({
				steps: steps?.filter((step) => step !== launch) ?? [],
				messages: messages ?? [],
			}),
		[steps, messages, launch],
	);
	const routed = attempt?.metadata?.routing;
	const routedExecutor =
		routed && typeof routed === "object" && "executor" in routed
			? String((routed as { executor: unknown }).executor)
			: "";
	const directory = useContext(WorkActorDirectoryContext);
	const assigned = routedExecutor || agentRun.executor;
	const actor = attempt
		? resolveWorkActor(
				workActorReference(attempt.executorType, attempt.executorId, {
					host: assigned,
					...attempt.metadata,
				}),
				executorLabel(assigned) ?? "Agent",
				directory,
			)
		: null;
	const agentName = actor?.name ?? executorLabel(assigned);
	const machineName =
		typeof attempt?.metadata?.machineName === "string"
			? attempt.metadata.machineName.trim()
			: "";
	// Before a runner admits the run there is no machine to name.
	const usageHold =
		waiting && !stale && !permissionHold ? run?.usageHold : undefined;
	const executor = attempt
		? [agentName ?? "Agent", machineName && `on ${machineName}`]
				.filter(Boolean)
				.join(" ")
		: waiting || (run && !run.live && !run.attemptId)
			? usageHold
				? null
				: "Waiting for a computer"
			: agentName;
	const needsPerson =
		outcome === "waiting_on_user" ||
		(live && attempt?.runtimeState === "waiting");
	const paused = !finished && !outcome && attempt?.runtimeState === "paused";
	const inactive = !live && !outcome && !finished;
	const question =
		latestStep?.kind === "question" ? latestStep.text : undefined;
	const waitReason =
		(needsPerson ? question : permissionHold)?.trim() ||
		(usageHold &&
			`${usageHold.explanation} Tedix starts it by itself, around ${absoluteTime(usageHold.retryAt)}. To start sooner, open the task and choose another agent.`) ||
		(waiting && !stale
			? "No app has started this task yet."
			: "Reason unknown.");
	let status = "Loading the run…";
	if (readDenied) status = "You don’t have permission to view this run.";
	else if (failed)
		status = "The run could not be loaded. Open the task to see it.";
	else if (run) {
		if (waiting)
			status = permissionHold
				? "Waiting for permission"
				: usageHold
					? "Waiting for usage allowance"
					: "Waiting for an app to start";
		else if (needsPerson) status = "Waiting on a person";
		else if (paused) status = "Paused";
		else if (live && !hasExecution) status = "Preparing to run";
		else if (inactive) status = "Run is inactive";
		else if (outcome === "succeeded" || (finished && !outcome)) status = "Done";
		else
			status = workRunStatus(
				{ ...run, live },
				attempt,
				undefined,
				new Date(now),
			);
		if (targetChanged) status += " · The selected run has changed";
		else if (stale) status += " · Latest status unavailable";
	}
	const stopRequested = Boolean(
		attemptId &&
		(sentStop === attemptId ||
			messages?.some((message) => message.kind === "stop")),
	);
	const hidden = showAll ? 0 : Math.max(0, entries.length - COMPACT_STEPS);
	const visible = hidden ? entries.slice(hidden) : entries;
	const title = agentRun.title || "Agent run";
	const commits = live
		? { shas: [], repository: null }
		: attemptCommits(attempt);
	const facts = live ? null : finishedRunFacts(attempt);
	const activeAttempt =
		!stale &&
		!failed &&
		!readDenied &&
		!targetChanged &&
		live &&
		!stopRequested &&
		attemptId
			? attemptId
			: undefined;
	const capabilities = run?.capabilities;
	const canFollowUp = onInterrupt && capabilities?.followUp !== false;
	const canInterrupt = onInterrupt && capabilities?.interrupt !== false;
	const canStop = Boolean(onStop && capabilities?.stop !== false);
	if (stopTarget && (stopTarget !== activeAttempt || !canStop)) {
		setStopTarget(undefined);
	}
	const composing =
		compose &&
		activeAttempt === compose.attemptId &&
		(compose.interrupt ? canInterrupt : canFollowUp)
			? compose
			: undefined;
	const sendBusy = sending || answering;
	const busy = sendBusy || stopPending || stopping;
	const currentReceipt =
		sent?.attemptId === attemptId
			? messages?.find((message) => message.id === sent?.clientRequestId)
			: undefined;
	const focusTrigger = (interrupt: boolean) => {
		(interrupt ? interruptTrigger : followUpTrigger).current?.focus();
	};
	const sendMessage = async (
		body: string,
		attemptId: string,
		interrupt: boolean,
	) => {
		if (!onInterrupt || !body || busy || writeInFlight.current) return;
		const prior = lastRequest.current;
		const request =
			prior?.attemptId === attemptId &&
			prior.interrupt === interrupt &&
			prior.body === body
				? prior
				: {
						body,
						attemptId,
						interrupt,
						clientRequestId: crypto.randomUUID(),
					};
		lastRequest.current = request;
		writeInFlight.current = true;
		setSending(true);
		setSendError(undefined);
		try {
			await onInterrupt(request);
			lastRequest.current = undefined;
			setSent(request);
			setCompose(undefined);
			focusTrigger(interrupt);
		} catch (error) {
			setSendError(
				isAuthorizationError(error)
					? "You don’t have permission to send a message to this run."
					: errorMessage(
							error,
							"Delivery unconfirmed. Retry to check or send this message.",
						),
			);
		} finally {
			writeInFlight.current = false;
			setSending(false);
		}
	};
	const startMessage = (target: string, interrupt: boolean) => {
		setCompose({ attemptId: target, interrupt });
		setDraft("");
		setSendError(undefined);
	};

	const lastStep = steps?.at(-1);
	const offered =
		activeAttempt && canFollowUp && !composing && lastStep?.kind === "question"
			? lastStep
			: undefined;
	const sendErrorNote = sendError ? (
		<Text as="p" role="caption" tone="error" className="m-0">
			<span role="alert">{sendError}</span>
		</Text>
	) : null;

	return (
		<li
			data-slot="agent-run-card"
			data-run-live={live}
			className="flex w-full min-w-0 justify-start"
		>
			<ChatCard
				aria-label={`Agent run: ${title}`}
				className="max-w-[860px] flex-1"
				icon={
					live && hasExecution && !needsPerson ? (
						<Loader aria-label="Run in progress" size={15} />
					) : failed || outcome === "failed" ? (
						<Warning size={15} className="text-kumo-warning" />
					) : outcome === "succeeded" ? (
						<Check size={15} className="text-kumo-success" />
					) : (
						<Robot size={15} />
					)
				}
				title={title}
				meta={
					<>
						{executor ? (
							<span data-slot="agent-run-executor">
								{actor?.harness ? (
									<span className="mr-1 inline-flex size-3.5 align-text-bottom">
										<HarnessMark harness={actor.harness} />
									</span>
								) : attempt &&
								  actor &&
								  (actor.image || attempt.executorType === "tedi") ? (
									<EntityAvatar
										kind="tedi"
										id={attempt.executorId}
										name={actor.name}
										image={actor.image}
										className="mr-1 inline-flex size-4 align-text-bottom"
									/>
								) : null}
								{executor} ·{" "}
							</span>
						) : null}
						<span role="status" data-slot="agent-run-status">
							{status}
						</span>
						{facts ? (
							<span className="block" data-slot="agent-run-facts">
								{facts}
							</span>
						) : null}
						{launch ? (
							<span className="block [overflow-wrap:anywhere]">
								{launch.text}
							</span>
						) : null}
					</>
				}
			>
				{children}
				{run &&
				(waiting ||
					needsPerson ||
					paused ||
					(live && !hasExecution) ||
					inactive) ? (
					<Text
						as="p"
						role="caption"
						className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
					>
						{workRunPlainText(waitReason)}
					</Text>
				) : null}
				{progress ? (
					<div className="min-w-0 type-tedix-caption">
						<Text as="p" role="caption" tone="secondary" className="m-0">
							Latest progress · {STEP_LABEL[progress.kind]} ·{" "}
							<time dateTime={new Date(progress.at).toISOString()}>
								{absoluteTime(new Date(progress.at).toISOString())}
							</time>
						</Text>
						<WorkRunResult
							text={progress.text}
							literal={!isWorkRunProse(progress.kind)}
						/>
					</div>
				) : null}
				{activeAttempt && offered?.choices ? (
					<>
						<QuestionChoices
							question={offered}
							disabled={busy}
							onAnswer={(choice) =>
								void sendMessage(choice, activeAttempt, false)
							}
						/>
						{sendErrorNote}
					</>
				) : null}
				{hidden ? (
					<div>
						<Button
							type="button"
							variant="ghost"
							size="xs"
							onClick={() => setShowAll(true)}
						>
							Show all {entries.length} steps
						</Button>
					</div>
				) : null}
				{visible.length ? (
					<ul
						aria-label="Run steps"
						tabIndex={showAll ? 0 : undefined}
						// The newest eight always show in full; the whole run scrolls.
						className={cn(
							"m-0 block list-none border-kumo-hairline border-t p-0 pt-2 [&>li+li]:mt-2",
							showAll && "max-h-96 overflow-y-auto",
						)}
					>
						{visible.map((entry) => (
							<WorkRunEntryRow
								key={entry.key}
								at={entry.at}
								step={"step" in entry ? entry.step : undefined}
								message={"message" in entry ? entry.message : undefined}
								live={live}
								ownMessageIds={ownMessageIds}
								viewerId={viewerId}
							/>
						))}
					</ul>
				) : null}
				{commits.shas.length ? (
					<Text
						as="p"
						data-slot="agent-run-commits"
						className="m-0 [overflow-wrap:anywhere]"
					>
						Changes saved:{" "}
						{commits.shas
							.slice(0, showCommits ? undefined : 10)
							.map((sha, index) => (
								<span key={sha}>
									{index ? ", " : ""}
									{commits.repository ? (
										<a
											href={`https://github.com/${commits.repository}/commit/${sha}`}
											target="_blank"
											rel="noreferrer"
											className="font-mono underline"
										>
											{sha.slice(0, 7)}
										</a>
									) : (
										<code>{sha.slice(0, 7)}</code>
									)}
								</span>
							))}
						{commits.shas.length > 10 && (
							<Button
								variant="link"
								size="sm"
								aria-expanded={showCommits}
								onClick={() => setShowCommits(!showCommits)}
							>
								{showCommits
									? "Show fewer commits"
									: `Show all ${commits.shas.length} commits`}
							</Button>
						)}
					</Text>
				) : null}
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					{/* Link-styled, but a real link: Button would announce it as a
					    button (role="button") although it navigates. */}
					<LinkComponent
						to="/work/items/$workItemId"
						params={{ workItemId: agentRun.workItemId }}
						className={buttonVariants({ variant: "link", size: "sm" })}
						onClick={onOpenTask}
					>
						View progress
						<CaretRight size={11} aria-hidden />
					</LinkComponent>
					{actions}
					{activeAttempt && canFollowUp ? (
						<Button
							ref={followUpTrigger}
							type="button"
							variant="outline"
							size="sm"
							aria-expanded={Boolean(composing && !composing.interrupt)}
							aria-controls={composing ? fieldId : undefined}
							onClick={() => {
								if (!busy && !(composing && !composing.interrupt))
									startMessage(activeAttempt, false);
							}}
						>
							Follow up
						</Button>
					) : null}
					{activeAttempt && canInterrupt ? (
						<Button
							ref={interruptTrigger}
							type="button"
							variant="outline"
							size="sm"
							aria-expanded={Boolean(composing && composing.interrupt)}
							aria-controls={composing ? fieldId : undefined}
							onClick={() => {
								if (!busy && !(composing && composing.interrupt))
									startMessage(activeAttempt, true);
							}}
						>
							Interrupt
						</Button>
					) : null}
					{(activeAttempt && canStop) || (live && stopRequested) ? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							aria-disabled={busy || stopRequested}
							onClick={() => {
								if (!busy && activeAttempt) setStopTarget(activeAttempt);
							}}
						>
							{stopRequested ? "Stop requested" : "Stop run"}
						</Button>
					) : null}
				</div>
				<div
					role="status"
					className="type-tedix-caption text-kumo-subtle empty:hidden"
				>
					{sendBusy
						? "Sending…"
						: sent && sent.attemptId === attemptId && !readDenied
							? currentReceipt?.appliedAt
								? "Message applied"
								: currentReceipt?.deliveredAt
									? "Delivered to the agent"
									: live
										? "Message sent · waiting for the agent"
										: "Message sent · application unconfirmed"
							: null}
				</div>
				{composing && onInterrupt ? (
					<form
						className="grid gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							void sendMessage(
								draft.trim(),
								composing.attemptId,
								composing.interrupt,
							);
						}}
					>
						<Label htmlFor={fieldId}>
							{composing.interrupt
								? "Interrupt with a message"
								: "Send a follow-up"}
						</Label>
						<Textarea
							id={fieldId}
							autoFocus
							value={draft}
							maxLength={4000}
							readOnly={busy}
							onChange={(event) => setDraft(event.target.value)}
						/>
						<Text role="caption" tone="secondary">
							{composing.interrupt
								? "Ask the agent to interrupt its current turn and apply this message."
								: "The agent can apply the message after its current turn."}
						</Text>
						{sendErrorNote}
						<div className="flex flex-wrap gap-2">
							<Button type="submit" size="sm" disabled={!draft.trim() || busy}>
								{sendBusy
									? "Sending…"
									: composing.interrupt
										? "Interrupt and send"
										: "Send follow-up"}
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={busy}
								onClick={() => {
									setCompose(undefined);
									focusTrigger(composing.interrupt);
								}}
							>
								Cancel
							</Button>
						</div>
					</form>
				) : null}
				<WorkRunStopConfirm
					open={Boolean(stopTarget && stopTarget === activeAttempt && canStop)}
					onOpenChange={(open) => {
						if (!open) setStopTarget(undefined);
					}}
					onStop={
						stopTarget && stopTarget === activeAttempt && canStop && onStop
							? async () => {
									if (writeInFlight.current)
										throw new Error("A request is already being sent.");
									writeInFlight.current = true;
									setStopPending(true);
									try {
										await onStop(stopTarget);
										setSentStop(stopTarget);
									} finally {
										writeInFlight.current = false;
										setStopPending(false);
									}
								}
							: undefined
					}
					stopping={stopPending || stopping}
					stopError={stopError}
					target={stopTarget ? { title, attemptId: stopTarget } : undefined}
				/>
			</ChatCard>
		</li>
	);
}
