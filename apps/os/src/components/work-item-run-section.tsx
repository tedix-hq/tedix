import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Textarea } from "@/components/kumo/textarea";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	useWorkItemRun,
	type WorkRunAttempt,
	WorkRunEntryRow,
	workRunEntries,
	WorkRunResult,
	WorkRunStopConfirm,
} from "@/components/work-item-run";
import { useOsFormattingPreferences } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { absoluteTime, relativeTime } from "@/lib/time";

/** How close to the end of the list still counts as reading the newest step. */
const FOLLOW_NEWEST_WITHIN_PX = 24;

function runOutcome(run: ListWorkAttemptStepsResult, attempt?: WorkRunAttempt) {
	if (run.live)
		return attempt?.runtimeState === "retrying" ? "Retrying" : "Running";
	switch (attempt?.outcome) {
		case "succeeded":
			return "Succeeded";
		case "landed_unverified":
			return "Landed, not verified";
		case "waiting_on_user":
			return "Waiting on your answer";
		case "failed":
			return "Failed";
		case "cancelled":
			return "Stopped";
		case "expired":
			return "Stopped reporting";
		default:
			return "Outcome not reported";
	}
}

function RunHeader({
	run,
	attempt,
	names,
}: {
	run: ListWorkAttemptStepsResult;
	attempt?: WorkRunAttempt;
	names?: ReadonlyMap<string, string>;
}) {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!run.live) return;
		const timer = setInterval(() => setNow(Date.now()), 10_000);
		return () => clearInterval(timer);
	}, [run.live]);
	// The dispatcher records its actual launch selection in the started step.
	const launch = run.steps
		.find((step) => step.kind === "started")
		?.text.match(/^Started (\S+) (.+?) on (.+) with model (.+)$/);
	const state = runOutcome(run, attempt);
	const start = attempt?.startedAt
		? Date.parse(attempt.startedAt)
		: run.steps[0]?.at;
	const end = attempt?.finishedAt
		? Date.parse(attempt.finishedAt)
		: run.live
			? now
			: run.steps.at(-1)?.at;
	const seconds =
		start !== undefined && end !== undefined
			? Math.max(0, Math.floor((end - start) / 1000))
			: null;
	const last = run.steps.at(-1)?.at;
	const agent =
		attempt && names?.get(`${attempt.executorType}:${attempt.executorId}`);
	const next = run.live
		? null
		: attempt?.outcome === "landed_unverified"
			? "Next: verify the accepted Work outcome on the deployed result. Landed source still needs that check."
			: attempt?.outcome === "waiting_on_user"
				? "Next: open Decisions to answer the request."
				: attempt?.outcome === "succeeded"
					? "Review the result and its evidence below."
					: "Next: review the settlement reason and task activity before starting another run.";
	return (
		<>
			<SectionDescription role="status">
				<Badge
					variant={
						attempt?.outcome === "failed"
							? "destructive"
							: attempt?.outcome === "succeeded"
								? "success"
								: "secondary"
					}
				>
					{state}
				</Badge>
			</SectionDescription>
			{!run.live ? (
				<p className="m-0 text-kumo-subtle">
					Attempt settlement: {state}. This assesses the run against the
					accepted Work outcome. A native session exit or an earlier runner
					result can differ; review the settlement reason below.
				</p>
			) : null}
			<dl className="m-0 grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
				{[
					[
						"Agent",
						agent ??
							(attempt?.executorType === "tedi" ? "Tedi" : "External agent"),
					],
					["Runner", launch?.[1] ?? "Not reported"],
					["Model", launch?.[4] ?? "Not reported"],
					["Machine", launch?.[3] ?? "Not reported"],
					[
						"Elapsed",
						seconds === null
							? "Not reported"
							: `${Math.floor(seconds / 60)}m ${seconds % 60}s`,
					],
					[
						"Last step",
						last === undefined
							? "No steps reported"
							: relativeTime(new Date(last).toISOString(), new Date(now)),
					],
				].map(([label, value]) => (
					<div key={label} className="min-w-0">
						<dt className="text-kumo-subtle">{label}</dt>
						<dd className="m-0 break-words">{value}</dd>
					</div>
				))}
			</dl>
			{!run.live && attempt?.summary ? (
				<WorkRunResult text={attempt.summary} />
			) : null}
			{next ? <p className="m-0 text-kumo-subtle">{next}</p> : null}
		</>
	);
}

/**
 * The newest run of a task: what the agent did, oldest first, with the
 * follow-ups people sent. While the run is in progress it also takes a
 * follow-up and a request to stop.
 */
export function WorkItemRunView({
	run,
	attempt,
	names,
	viewerId,
	ownMessageIds,
	onSend,
	sending = false,
	sendError,
	onStop,
	stopping = false,
	stopError,
	history,
	readOnly = false,
}: {
	run: ListWorkAttemptStepsResult;
	attempt?: WorkRunAttempt;
	history?: React.ReactNode;
	readOnly?: boolean;
	/** `type:id` to display name. */
	names?: ReadonlyMap<string, string>;
	/** The signed-in person; their own messages read as "You". */
	viewerId?: string;
	/** Messages sent from this page; "You" before the profile has loaded. */
	ownMessageIds?: ReadonlySet<string>;
	/**
	 * Resolves once the follow-up is stored; the draft is cleared then. With
	 * `interrupt` the agent's current step is stopped to apply it right away.
	 */
	onSend?: (body: string, interrupt?: boolean) => Promise<unknown>;
	sending?: boolean;
	sendError?: unknown;
	onStop?: () => Promise<unknown>;
	stopping?: boolean;
	stopError?: unknown;
}) {
	useOsFormattingPreferences();
	const [draft, setDraft] = useState("");
	const [confirmStop, setConfirmStop] = useState(false);
	const list = useRef<HTMLUListElement>(null);
	const followNewest = useRef(true);
	const { steps, messages } = run;
	const entries = useMemo(
		() => workRunEntries({ steps, messages }),
		[steps, messages],
	);
	const stopRequested = run.messages.some((message) => message.kind === "stop");
	const fieldId = `work-run-follow-up-${run.attemptId ?? "none"}`;
	const sendDraft = (interrupt: boolean) => {
		const body = draft.trim();
		if (!body || sending || !onSend) return;
		void onSend(body, interrupt).then(
			() => setDraft(""),
			() => {},
		);
	};

	useLayoutEffect(() => {
		const element = list.current;
		if (element && followNewest.current)
			element.scrollTop = element.scrollHeight;
	}, [entries.length]);

	return (
		<PageSection aria-label="Run" data-run-live={run.live}>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Run</SectionTitle>
				</SectionHeading>
				{history}
			</SectionHeader>
			<RunHeader run={run} attempt={attempt} names={names} />
			{entries.length ? (
				<Collection
					ref={list}
					aria-label="Run steps"
					tabIndex={0}
					// A block list: grid rows would shrink to fit the height limit.
					className="block max-h-96 overflow-y-auto [&>li]:px-4 [&>li]:py-2"
					onScroll={(event) => {
						const element = event.currentTarget;
						followNewest.current =
							element.scrollHeight - element.scrollTop - element.clientHeight <
							FOLLOW_NEWEST_WITHIN_PX;
					}}
				>
					{entries.map((entry) => (
						<WorkRunEntryRow
							key={entry.key}
							at={entry.at}
							step={"step" in entry ? entry.step : undefined}
							message={"message" in entry ? entry.message : undefined}
							live={run.live}
							ownMessageIds={ownMessageIds}
							names={names}
							viewerId={viewerId}
						/>
					))}
				</Collection>
			) : (
				<p className="m-0 border-kumo-hairline border-t py-3 text-kumo-subtle type-tedix-body">
					{run.live
						? "No steps received yet. The runner may still be starting or may not report steps."
						: "This run ended without reporting steps. The runner may not support step reporting; review its outcome and task activity."}
				</p>
			)}
			{run.live && !readOnly ? (
				<form
					className="grid gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						sendDraft(false);
					}}
				>
					<Label htmlFor={fieldId}>Send a follow-up</Label>
					<Textarea
						id={fieldId}
						value={draft}
						onChange={(event) => setDraft(event.target.value)}
						maxLength={4000}
						disabled={sending}
						placeholder="The agent reads it when its current step ends. Send now stops that step first."
					/>
					{sendError ? (
						<p role="alert" className="m-0">
							{errorMessage(sendError, "The follow-up could not be sent.")}
						</p>
					) : null}
					<div className="flex flex-wrap items-center gap-2">
						<Button type="submit" disabled={!draft.trim() || sending}>
							{sending ? "Sending…" : "Send"}
						</Button>
						{run.live ? (
							<>
								<Button
									type="button"
									variant="outline"
									disabled={!draft.trim() || sending}
									onClick={() => sendDraft(true)}
								>
									Send now
								</Button>
								<Button
									type="button"
									variant="outline"
									disabled={stopRequested}
									onClick={() => setConfirmStop(true)}
								>
									{stopRequested ? "Stop requested" : "Stop run"}
								</Button>
							</>
						) : null}
					</div>
					<WorkRunStopConfirm
						open={confirmStop}
						onOpenChange={setConfirmStop}
						onStop={onStop}
						stopping={stopping}
						stopError={stopError}
					/>
				</form>
			) : null}
		</PageSection>
	);
}

/**
 * The Run section of the task page. It appears once the newest Attempt has
 * reported a step or is in progress.
 */
export function WorkItemRunSection({
	itemId,
	names,
}: {
	itemId: string;
	names?: ReadonlyMap<string, string>;
}) {
	const [selected, setSelected] = useState("");
	const {
		run,
		attempt,
		attempts,
		failed,
		viewerId,
		ownMessageIds,
		send,
		stop,
	} = useWorkItemRun(itemId, false, selected || undefined);
	if (failed)
		return (
			<PageSection aria-label="Run">
				<p role="alert">
					The run could not be loaded. Reload the page to try again.
				</p>
			</PageSection>
		);
	if (!run?.attemptId) return null;
	return (
		<WorkItemRunView
			key={run.attemptId}
			run={run}
			attempt={attempt}
			readOnly={Boolean(selected)}
			history={
				attempts.length > 1 ? (
					<Select
						value={selected}
						onValueChange={(value) => setSelected(value ?? "")}
					>
						<SelectTrigger aria-label="Earlier runs">
							<SelectValue placeholder="Earlier runs" />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="">Latest run</SelectItem>
							{attempts.slice(1).map((row) => (
								<SelectItem key={row.id} value={row.id}>
									Run {row.attemptNumber} ·{" "}
									{row.outcome?.replaceAll("_", " ") ?? row.runtimeState} ·{" "}
									{absoluteTime(row.startedAt)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				) : undefined
			}
			names={names}
			viewerId={viewerId}
			ownMessageIds={ownMessageIds}
			onSend={(body, interrupt) =>
				send.mutateAsync({
					body,
					interrupt,
					attemptId: run.attemptId ?? undefined,
				})
			}
			sending={send.isPending}
			sendError={send.error}
			onStop={() => stop.mutateAsync()}
			stopping={stop.isPending}
			stopError={stop.error}
		/>
	);
}
