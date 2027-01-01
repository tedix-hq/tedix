import { LIVE_QUERY_META } from "@/lib/live-meta";
import {
	readCreditStop,
	taskCreditStopGuidance,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { markdownLineToPlainText } from "@tedix/api-contract/utils/markdown-plain-text";
import {
	isWorkCreditStop,
	WORK_CREDIT_STOP_REASON,
} from "@tedix/api-contract/utils/work-credit-stop";
import type {
	ListWorkAttemptStepsResult,
	WorkAttemptMessage,
	WorkAttemptStep,
} from "@tedix/api-contract/schemas/work-attempt-steps";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useEffect, useRef, useState } from "react";
import { ChatMarkdown } from "@/components/chat-markdown";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osTimeZone } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import {
	workItemAttemptsQueryOptions,
	workItemReadinessQueryOptions,
	workItemRunStepsQueryOptions,
} from "@/lib/query-options/work";
import { absoluteTime, relativeTime, formatDateTime } from "@/lib/time";
import { STEP_LABEL } from "@/lib/work-step-label";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

/**
 * What the task page's Run section and the chat's run card share: how a run
 * is read and refreshed, how one step or message reads, the status line, and
 * the question asked before a run is stopped.
 */

const NO_OWN_MESSAGES: ReadonlySet<string> = new Set();

/** The fields of the newest Attempt the status line reads. */
export type WorkRunAttempt = {
	id: string;
	executorType: string;
	executorId: string;
	outcome: string | null;
	startedAt?: string | null;
	finishedAt?: string | null;
	heartbeatAt?: string | null;
	runtimeState?: string;
	attemptNumber?: number;
	summary?: string | null;
	metadata?: Record<string, unknown>;
};

export type WorkRunEntry =
	| { key: string; at: number; step: WorkAttemptStep }
	| { key: string; at: number; message: WorkAttemptMessage };

/**
 * Steps and sent messages in the order they happened. The runner also records
 * a received follow-up as a step; that step is left out when the message that
 * caused it is already listed, so one follow-up reads as one line.
 */
export function workRunEntries(
	run: Pick<ListWorkAttemptStepsResult, "steps" | "messages">,
): WorkRunEntry[] {
	const followUps = run.messages
		.filter((message) => message.kind === "follow_up")
		.map((message) => message.body.trim());
	const entries: WorkRunEntry[] = [];
	for (const step of run.steps) {
		const text = step.text.trim().replace(/(…|\.\.\.)$/, "");
		if (
			step.kind === "follow_up" &&
			text &&
			followUps.some((body) => body.startsWith(text))
		)
			continue;
		entries.push({ key: `step-${step.seq}`, at: step.at, step });
	}
	for (const message of run.messages) {
		const at = Date.parse(message.createdAt);
		entries.push({
			key: `message-${message.id}`,
			at: Number.isNaN(at) ? 0 : at,
			message,
		});
	}
	// A stable sort keeps steps in seq order when two share a millisecond.
	return entries.sort((a, b) => a.at - b.at);
}

function clockTime(at: number): string {
	const timeZone = osTimeZone();
	return formatDateTime(new Date(at), {
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
		...(timeZone ? { timeZone } : {}),
	});
}

function senderLabel(
	message: WorkAttemptMessage,
	ownMessageIds: ReadonlySet<string>,
	names?: ReadonlyMap<string, string>,
	viewerId?: string,
): string {
	if (
		ownMessageIds.has(message.id) ||
		(message.senderType === "user" && message.senderId === viewerId)
	)
		return "You";
	const known = names?.get(`${message.senderType}:${message.senderId}`);
	if (known) return known;
	if (message.senderType === "user") return "Team member";
	return message.senderType === "tedi" ? "A tedi" : "An agent";
}

export function workRunStatus(
	run: Pick<ListWorkAttemptStepsResult, "live" | "steps">,
	attempt: WorkRunAttempt | undefined,
	names?: ReadonlyMap<string, string>,
	now = new Date(),
): string {
	const iso = (at: number | undefined) =>
		at === undefined ? null : new Date(at).toISOString();
	const first = iso(run.steps[0]?.at);
	const last = iso(run.steps.at(-1)?.at);
	if (run.live) {
		const executor = attempt
			? names?.get(`${attempt.executorType}:${attempt.executorId}`)
			: undefined;
		const started = attempt?.startedAt ?? first;
		return `Running${executor ? ` on ${executor}` : ""}${started ? `, started ${relativeTime(started, now)}` : ""}`;
	}
	const ended = attempt?.finishedAt ?? last;
	const when = ended ? ` ${relativeTime(ended, now)}` : "";
	if (attempt?.outcome === "waiting_on_user")
		return `Waiting on a person${when}`;
	if (attempt?.outcome === "cancelled") return `Stopped${when}`;
	if (attempt?.outcome === "landed_unverified")
		return `Change saved, not checked${when}`;
	if (attempt?.outcome === "failed") return `Failed${when}`;
	if (attempt?.outcome === "rejected") return `Rejected${when}`;
	if (attempt?.outcome === "succeeded") return `Finished${when}`;
	if (run.steps.at(-1)?.kind === "finished") return `Finished${when}`;
	const lastUpdate = attempt?.heartbeatAt ?? last;
	return `Stopped reporting${lastUpdate ? `, last update ${relativeTime(lastUpdate, now)}` : ""}`;
}

const LEGACY_MISSING_FAILURE_REASON =
	"Failed: Attempt failed without a reported reason; inspect its run history.";
const MISSING_FAILURE_REASON =
	"The run failed without giving a reason. Check its history.";

/** Stored lane notes may end in a truncated declaration or validation error. */
function workRunResultText(raw: string): string {
	const boundary = raw.search(
		/\bTEDIX_(?:LANE_RESULT|WORK_RESULT|WORK_VERIFIED)\b|\{\s*"(?:workItemId|workVersion|contractVersion|outcomeText|outcome|commitSha)"|\[\s*\{\s*"(?:expected|code)"/,
	);
	const visible = boundary < 0 ? raw : raw.slice(0, boundary).trim();
	const missingReason = visible.startsWith(LEGACY_MISSING_FAILURE_REASON);
	const prose = (
		missingReason
			? visible.slice(LEGACY_MISSING_FAILURE_REASON.length)
			: visible
	)
		.trim()
		.replace(/^Result:\s*/, "")
		.replace(/^Failed:\s*"keys":\s*\[\s*/, "");
	if (missingReason && prose) return `Agent report:\n${prose}`;
	if (boundary < 0) return missingReason ? MISSING_FAILURE_REASON : raw;
	if (prose) return prose;
	// Decode complete characters even when storage cut the final JSON string.
	const field = (key: string) => {
		const match = new RegExp(
			`"${key}"\\s*:\\s*"((?:[^"\\\\\\u0000-\\u001f]|\\\\(?:["\\\\/bfnrt]|u[\\da-fA-F]{4}))*)`,
		).exec(raw);
		return match ? (JSON.parse(`"${match[1]}"`) as string) : undefined;
	};
	const outcome = field("outcome") ?? field("verificationOutcome");
	const detail = field("remaining") ?? field("unverified") ?? field("reason");
	if (missingReason)
		return detail ? `Agent report:\n${detail}` : MISSING_FAILURE_REASON;
	return [
		outcome
			? `Agent-reported result: ${outcome.replaceAll("_", " ")}.`
			: "The agent reported a result. Check the final run outcome.",
		detail,
	]
		.filter(Boolean)
		.join("\n");
}

/** A runner report longer than this many lines opens on demand. */
const REPORT_PREVIEW_LINES = 3;

export function workRunPlainText(text: string): string {
	return sanitizeUntrustedText(
		text.split(/\r?\n/).map(markdownLineToPlainText).join("\n"),
	);
}

export function isWorkRunProse(kind: WorkAttemptStep["kind"]): boolean {
	return (
		kind === "message" ||
		kind === "question" ||
		kind === "error" ||
		kind === "finished"
	);
}

/**
 * The runner report: its first three lines, with the rest behind a
 * disclosure, closed by default.
 */
export function WorkRunResult({
	text,
	literal = false,
}: {
	text: string;
	literal?: boolean;
}) {
	const readable = workRunResultText(text);
	const [open, setOpen] = useState(false);
	// Wrapped lines count too: a long single paragraph clamps the same way.
	const long =
		readable.split("\n").length > REPORT_PREVIEW_LINES || readable.length > 280;
	const full = literal ? (
		<p className="m-0 whitespace-pre-wrap wrap-anywhere">{readable}</p>
	) : (
		<ChatMarkdown content={readable} preserveLineBreaks />
	);
	return (
		<>
			{long ? (
				<Collapsible
					open={open}
					onOpenChange={setOpen}
					className="grid min-w-0 gap-1"
				>
					{open ? (
						full
					) : (
						<p className="m-0 line-clamp-3 whitespace-pre-wrap wrap-anywhere">
							{literal ? readable : workRunPlainText(readable)}
						</p>
					)}
					<CollapsibleTrigger className="justify-self-start">
						{open ? "Show less" : "Show full report"}
					</CollapsibleTrigger>
				</Collapsible>
			) : (
				full
			)}
			{readable !== text ? (
				<Collapsible className="min-w-0 text-kumo-subtle">
					<CollapsibleDefaultTrigger>
						Raw run diagnostics
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<pre className="whitespace-pre-wrap break-words">{text}</pre>
					</CollapsibleDefaultContent>
				</Collapsible>
			) : null}
		</>
	);
}

function followUpStatus(message: WorkAttemptMessage, live: boolean) {
	if (message.kind !== "follow_up") return null;
	if (message.appliedAt) return "Applied";
	if (!live)
		return message.deliveredAt
			? "Delivered to the agent. The run ended before applying it."
			: "Not applied: the run ended first";
	if (message.deliveredAt) return "Delivered to the agent";
	return message.interrupt
		? "Queued to interrupt the current step"
		: "Waiting to be delivered";
}

/**
 * Memoized on the step or message itself, which a refresh keeps as the same
 * object: a refresh that adds a step leaves the rows above it alone.
 */
export const WorkRunEntryRow = memo(function WorkRunEntryRow({
	at,
	step,
	message,
	live,
	ownMessageIds = NO_OWN_MESSAGES,
	names,
	viewerId,
}: {
	at: number;
	step?: WorkAttemptStep;
	message?: WorkAttemptMessage;
	live: boolean;
	ownMessageIds?: ReadonlySet<string>;
	names?: ReadonlyMap<string, string>;
	viewerId?: string;
}) {
	const time = (
		<Text as="span" role="label" tone="mono-secondary" className="pt-0.5">
			<time
				dateTime={new Date(at).toISOString()}
				title={absoluteTime(new Date(at).toISOString())}
			>
				{clockTime(at)}
			</time>
		</Text>
	);
	if (step) {
		const inline =
			step.kind === "command" ||
			step.kind === "tool" ||
			step.kind === "file_change";
		const ended =
			step.kind === "finished" && step.text.match(/^Agent run ended: (\S+)$/);
		const creditStop =
			step.kind === "error" || step.kind === "finished"
				? readCreditStop(step.text)
				: null;
		const text = ended
			? `The agent reported ${ended[1]}. See the run header for the final outcome.`
			: creditStop?.code === "monthly_credit_limit_reached"
				? WORK_CREDIT_STOP_REASON
				: creditStop
					? taskCreditStopGuidance(creditStop.code)
					: workRunResultText(step.text);
		return (
			<li
				className={`grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 ${step.kind === "error" ? "border-l-2 border-kumo-danger bg-kumo-danger-tint" : step.kind === "message" || step.kind === "question" ? "bg-kumo-tint/50" : ""}`}
				data-run-step={step.kind}
			>
				{time}
				<div className="min-w-0">
					<Text
						as="span"
						role="label"
						tone={step.kind === "error" ? "error" : "secondary"}
						weight="medium"
						className={inline ? "inline mr-2" : "block"}
					>
						{STEP_LABEL[step.kind]}
					</Text>
					{step.text &&
						(isWorkRunProse(step.kind) ? (
							<ChatMarkdown content={text} preserveLineBreaks />
						) : (
							<Text
								role={step.kind === "command" ? "control" : undefined}
								tone={step.kind === "command" ? "mono" : "default"}
								className={
									inline
										? "m-0 inline wrap-anywhere"
										: "m-0 whitespace-pre-wrap wrap-anywhere"
								}
							>
								{text}
							</Text>
						))}
				</div>
			</li>
		);
	}
	if (!message) return null;
	const sender = senderLabel(message, ownMessageIds, names, viewerId);
	const delivery = followUpStatus(message, live);
	return (
		<li
			className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3"
			data-run-message={message.kind}
		>
			{time}
			<div className="min-w-0">
				{message.kind === "stop" ? (
					<Text className="m-0">Stop requested by {sender}</Text>
				) : (
					<Text className="m-0 whitespace-pre-wrap break-words">
						<Text as="span" weight="medium">
							{sender}:
						</Text>{" "}
						{message.body}
					</Text>
				)}
				{delivery ? (
					<Text as="span" role="label" tone="secondary" className="block">
						{delivery}
					</Text>
				) : null}
			</div>
		</li>
	);
});

/** Asks before a run is stopped; stays open until the request settles. */
export function WorkRunStopConfirm({
	open,
	onOpenChange,
	onStop,
	stopping = false,
	stopError,
	target,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onStop?: () => Promise<unknown>;
	stopping?: boolean;
	stopError?: unknown;
	target?: { title: string; attemptId: string };
}) {
	return (
		<ConfirmDialog
			open={open}
			onOpenChange={onOpenChange}
			title={target ? `Stop ${target.title}?` : "Stop this run?"}
			description={
				target
					? "Ask the agent to stop this run. Saved work stays. The task status will update when the run ends."
					: "The agent stops working on this task and the run is recorded as cancelled. Work it has already saved stays."
			}
			confirmLabel="Stop run"
			pendingLabel="Sending stop request…"
			retryLabel="Try again"
			cancelLabel="Keep running"
			destructive
			isPending={stopping}
			error={stopError}
			onConfirm={() => {
				if (!onStop) return;
				void onStop().then(
					() => onOpenChange(false),
					() => {},
				);
			}}
		/>
	);
}

/**
 * The newest run of a task, kept current. When the server says new steps
 * arrived it asks for the steps after the last one shown, and it reads once
 * more when the run ends.
 */
export function useWorkItemRunRead(itemId: string, attemptId?: string) {
	const client = useQueryClient();
	const options = workItemRunStepsQueryOptions(itemId, attemptId);
	const run = useQuery({
		...options,
		staleTime: 0,
		meta: LIVE_QUERY_META,
	});
	// Read with the run, so a runner that stops reporting shows.
	const attempts = useQuery({
		...workItemAttemptsQueryOptions(itemId),
		meta: LIVE_QUERY_META,
	});
	const live = run.data?.live;
	const wasLive = useRef(false);
	useEffect(() => {
		if (wasLive.current && live === false) {
			// The last steps and the outcome land with the end of the run.
			void client.invalidateQueries({ queryKey: options.queryKey });
			void client.invalidateQueries({
				queryKey: osQuery.workItems.listAttempts.key(),
			});
		}
		if (live !== undefined) wasLive.current = live;
	}, [live, client, options.queryKey]);

	useEffect(() => {
		if (!live || typeof window === "undefined") return;
		const onReconnect = () => {
			if (
				typeof document !== "undefined" &&
				document.visibilityState === "hidden"
			)
				return;
			void client.invalidateQueries({ queryKey: options.queryKey });
		};
		window.addEventListener("online", onReconnect);
		document.addEventListener("visibilitychange", onReconnect);
		return () => {
			window.removeEventListener("online", onReconnect);
			document.removeEventListener("visibilitychange", onReconnect);
		};
	}, [live, client, options.queryKey]);

	const newest = attempts.data?.data;
	const attempt: WorkRunAttempt | undefined = run.data
		? (newest?.find((row) => row.id === run.data.attemptId) ??
			(run.data.attemptId ? undefined : newest?.[0]))
		: undefined;
	return {
		run: run.data,
		/** The run could not be read at all (no cached steps to show). */
		failed: run.isError && !run.data,
		runError: run.error,
		retry: () => {
			void run.refetch();
			void attempts.refetch();
		},
		retrying: run.isFetching,
		attempt,
		attempts: attempts.data?.data ?? [],
	};
}

export function useWorkItemRun(itemId: string, attemptId?: string) {
	const read = useWorkItemRunRead(itemId, attemptId);
	const client = useQueryClient();
	// Already loaded by the shell; this adds a reader, not a request.
	const viewer = useQuery(userProfileQueryOptions());
	const newestCreditStop =
		read.attempt !== undefined &&
		read.attempt.id === read.attempts[0]?.id &&
		isWorkCreditStop(read.attempt);
	const readiness = useQuery({
		...workItemReadinessQueryOptions(itemId),
		enabled: newestCreditStop,
	});
	const [ownMessageIds, setOwnMessageIds] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const refreshRun = () =>
		client.invalidateQueries({
			queryKey: workItemRunStepsQueryOptions(itemId, attemptId).queryKey,
		});
	const send = useMutation({
		networkMode: "always",
		mutationFn: (followUp: {
			body: string;
			interrupt?: boolean;
			attemptId?: string;
			clientRequestId?: string;
			repositoryFeedbackRequestId?: string;
		}) =>
			osApi.workItems.sendAttemptMessage({
				id: itemId,
				body: followUp.body,
				...(followUp.attemptId ? { attemptId: followUp.attemptId } : {}),
				...(followUp.interrupt ? { interrupt: true } : {}),
				...(followUp.clientRequestId
					? { clientRequestId: followUp.clientRequestId }
					: {}),
				...(followUp.repositoryFeedbackRequestId
					? {
							repositoryFeedbackRequestId: followUp.repositoryFeedbackRequestId,
						}
					: {}),
			}),
		onSuccess: (message) => {
			setOwnMessageIds((ids) => new Set(ids).add(message.id));
			void refreshRun();
		},
		// Refresh if another answer won or a newer run took over.
		onError: refreshRun,
	});
	const stop = useMutation({
		networkMode: "always",
		mutationFn: (target?: string) =>
			osApi.workItems.stopAttempt({ id: itemId, attemptId: target }),
		onSuccess: (message) => {
			setOwnMessageIds((ids) => new Set(ids).add(message.id));
			return client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		},
		onError: refreshRun,
	});
	return {
		...read,
		/** The newest run stopped for lack of credits and the task can start. */
		canRestart: newestCreditStop && readiness.data?.ready === true,
		viewerId: viewer.data?.id,
		ownMessageIds,
		send,
		stop,
	};
}
