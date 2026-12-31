import { ChatMarkdown } from "@/components/chat-markdown";
import type { ReactNode } from "react";
import { LoadingArea } from "@/components/loading-area";
import {
	PROJECTION_FAILURE_FALLBACK,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { useQuery } from "@tanstack/react-query";
import { orpcErrorCode } from "@/lib/orpc-error";
import { readWorkAttemptTelemetry } from "@/lib/work-attempt-telemetry";
import { LoadError } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { attemptCommits } from "@/components/work-attempt-commits";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { SectionCollection } from "@/components/kumo/page";
import { CopyableId } from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import {
	formatPercent,
	useOsFormattingPreferences,
	sentenceCase,
} from "@/lib/format";
import { settingsPagePath } from "@/lib/os-settings-pages";
import { ROUTING_MODE_LABELS } from "@tedix/api-contract/utils/routing-mode";
import type { RoutingModeSource } from "@tedix/api-contract/schemas/routing-mode";
import type { WorkItemKind } from "@tedix/api-contract/schemas/work-item-fields";
import { workItemRoutingModeQueryOptions } from "@/lib/query-options/work";
import { isAttemptInProgress } from "@/lib/work-check-state";
import { workResult } from "@/lib/work-result";
import { absoluteTime } from "@/lib/time";

export type WorkAttemptActivityFields = {
	executorSessionId?: string | null;
	externalSessionKey?: string | null;
	heartbeatAt?: string | null;
	expiresAt?: string | null;
	finishedAt?: string | null;
	summary?: string | null;
	metadata?: Record<string, unknown>;
	runnerMetrics?: Record<string, unknown>;
};

function workAttemptSessionLabel(session: string): string {
	if (!session.startsWith("codex:")) return "Agent session";
	const slug =
		/^codex:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}[-:]([a-z][a-z0-9-]*)$/i.exec(
			session,
		)?.[1];
	return slug ? `Codex chat · ${slug}` : "Codex chat";
}

export function WorkAttemptActivity({
	attempt,
	runId,
}: {
	attempt: WorkAttemptActivityFields;
	/** Set where a person may need to copy the run's ID. */
	runId?: string;
}) {
	useOsFormattingPreferences();
	const session = attempt.externalSessionKey || attempt.executorSessionId;
	const timestamp = attempt.finishedAt ?? attempt.heartbeatAt;
	const telemetry = readWorkAttemptTelemetry(attempt);
	// Facts the run did not report are left out, as on the run's own page.
	const routing = [
		telemetry.runner && `Runner ${telemetry.runner}`,
		telemetry.routingRule && `Routing rule ${telemetry.routingRule}`,
	]
		.filter(Boolean)
		.join(" · ");
	const overdue =
		!attempt.finishedAt &&
		attempt.expiresAt &&
		Date.parse(attempt.expiresAt) <= Date.now();
	return (
		<Collapsible className="grid gap-0.5 whitespace-normal">
			{overdue ? (
				<Text as="span" role="label" tone="secondary">
					Update overdue
				</Text>
			) : null}
			{timestamp ? (
				<Text as="span" role="label" tone="secondary">
					{attempt.finishedAt ? "Finished" : "Last update"}{" "}
					<time dateTime={timestamp} title={absoluteTime(timestamp)}>
						{absoluteTime(timestamp)}
					</time>
				</Text>
			) : null}
			{routing ? (
				<Text as="span" role="label" tone="secondary" className="break-words">
					{routing}
				</Text>
			) : null}
			{telemetry.summaryLine ? (
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="tabular-nums"
					data-attempt-telemetry=""
				>
					{telemetry.summaryLine}
				</Text>
			) : null}
			{telemetry.routingReason ? (
				<Text as="span" role="label" tone="secondary" className="break-words">
					{telemetry.routingReason}
				</Text>
			) : null}
			{session || runId ? (
				<>
					<CollapsibleDefaultTrigger>
						Technical details
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						{session ? (
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="break-all"
							>
								{workAttemptSessionLabel(session)}
							</Text>
						) : null}
						{runId ? <CopyableId value={runId} label="Run ID" /> : null}
					</CollapsibleDefaultContent>
				</>
			) : null}
		</Collapsible>
	);
}

export function attemptOutcomeLabel(attempt: {
	outcome: string | null;
	runtimeState: string;
}) {
	if (attempt.outcome === "landed_unverified")
		return "Change made · Live result unverified";
	if (attempt.outcome) return sentenceCase(attempt.outcome);
	return isAttemptInProgress(attempt.runtimeState)
		? "In progress"
		: "No recorded outcome";
}

export function WorkRecordedOutcome({
	onRetry,
	retrying,
	attempt,
	showRunDetails,
	answer,
	handIn,
	pending = false,
	error,
}: {
	/** What a person handed in, when a person did this task. */
	handIn?: { by: string; note?: string };
	attempt?: {
		runtimeState: string;
		outcome: string | null;
	} & WorkAttemptActivityFields;
	showRunDetails: boolean;
	/** The whole answer, when the run's text is one. */
	answer?: ReactNode;
	pending?: boolean;
	error?: unknown;
	onRetry?: () => unknown;
	retrying?: boolean;
}) {
	const commits = showRunDetails
		? attemptCommits(attempt)
		: { shas: [], repository: null };
	const result = workResult(attempt?.summary);
	const loading =
		pending ||
		(attempt?.outcome === null && isAttemptInProgress(attempt.runtimeState));
	return (
		<SectionCollection
			title="Result"
			description={
				handIn
					? `Handed in by ${handIn.by}.`
					: attempt && !loading && !error
						? "What the agent reported."
						: "How this task ended."
			}
			empty="No result was written down."
		>
			<li className="grid gap-2">
				{handIn ? (
					<Text
						as="p"
						tone={handIn.note ? undefined : "secondary"}
						className="m-0 whitespace-pre-wrap wrap-anywhere"
					>
						{handIn.note ?? "They did not add a note."}
					</Text>
				) : error ? (
					<WorkReadFailure
						fallback={PROJECTION_FAILURE_FALLBACK}
						title="Recorded outcome unavailable"
						error={error}
						onRetry={onRetry}
						retrying={retrying}
					/>
				) : loading ? (
					<LoadingArea className="h-16" label="Loading recorded outcome" />
				) : attempt ? (
					<>
						{attempt.outcome !== "succeeded" ? (
							<Text weight="medium">{attemptOutcomeLabel(attempt)}</Text>
						) : null}
						{answer ?? (
							<>
								<Text as="p" weight="medium" className="m-0 break-words">
									{result.change ?? "See run details for the full result."}
								</Text>
								<dl className="m-0 grid gap-2">
									{(
										[
											["Live status", result.live],
											["Not checked", result.checks],
											["Action needed", result.action],
											["Next step", result.next],
										] as const
									)
										.filter(([, value]) => value)
										.map(([label, value]) => (
											<div
												key={label}
												className="grid grid-cols-[7rem_minmax(0,1fr)] items-baseline gap-2"
											>
												<dt className="text-kumo-subtle type-tedix-label">
													{label}
												</dt>
												<dd className="m-0 break-words type-tedix-body">
													{value}
												</dd>
											</div>
										))}
								</dl>
								{result.live || result.checks ? null : (
									<Text as="p" role="label" tone="secondary">
										The agent did not say whether the result was checked.
									</Text>
								)}
							</>
						)}
						{showRunDetails ? (
							<Collapsible>
								<CollapsibleDefaultTrigger>
									Run details and commits
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									<div className="grid min-w-0 gap-2">
										<Text weight="medium">
											Latest run: {sentenceCase(attempt.runtimeState)} ·{" "}
											{attemptOutcomeLabel(attempt)}
										</Text>
										<WorkAttemptActivity attempt={attempt} />
										{attempt.summary ? (
											<ChatMarkdown
												content={attempt.summary}
												preserveLineBreaks
											/>
										) : null}
										{!attempt.finishedAt || !attempt.outcome ? (
											<Text as="p" role="label" tone="secondary">
												The latest run has no recorded outcome.
											</Text>
										) : null}
										<Text as="p" role="label" tone="secondary">
											Recorded commits
										</Text>
										{commits.shas.length ? (
											commits.shas.map((sha) => (
												<span
													key={sha}
													className="flex flex-wrap items-center gap-2"
												>
													{commits.repository ? (
														<Link
															href={`https://github.com/${commits.repository}/commit/${sha}`}
															target="_blank"
															rel="noreferrer"
															className="font-mono"
														>
															{sha.slice(0, 7)}
														</Link>
													) : (
														<code>{sha.slice(0, 7)}</code>
													)}
													<ClipboardText
														text={sha}
														textToCopy={sha}
														size="sm"
														className="max-w-full"
													/>
												</span>
											))
										) : (
											<Text as="p" role="label" tone="secondary">
												No commits recorded for this run.
											</Text>
										)}
									</div>
								</CollapsibleDefaultContent>
							</Collapsible>
						) : null}
					</>
				) : (
					<Text as="p" role="body" tone="secondary">
						The task was marked complete. Nobody wrote down a result.
					</Text>
				)}
			</li>
		</SectionCollection>
	);
}

const ROUTING_MODE_SOURCE_COPY: Record<RoutingModeSource, string> = {
	work_item: "pinned on this task",
	project: "pinned on this task's project",
	organization: "set for the organization",
	default: "the default, because nothing is set",
};

/** Which routing mode the next run of this Work Item uses, and where it comes from. */
export function WorkItemRoutingMode({
	itemId,
	workKind,
}: {
	itemId: string;
	workKind: WorkItemKind;
}) {
	const resolved = useQuery({
		...workItemRoutingModeQueryOptions(itemId),
		enabled: workKind === "coding",
	});
	if (workKind !== "coding") return null;
	if (resolved.isPending)
		return (
			<Skeleton
				role="status"
				aria-label="Loading routing mode"
				className="h-5 w-48 max-w-full"
			/>
		);
	if (resolved.isError && orpcErrorCode(resolved.error) === "FORBIDDEN")
		return null;
	if (resolved.isError)
		return (
			<LoadError
				title="Routing mode could not be loaded"
				error={resolved.error}
				onRetry={resolved.refetch}
				retrying={resolved.isFetching}
			/>
		);
	const { mode, source, economySuccessFloor } = resolved.data;
	const pinned = source === "work_item";
	return (
		<section aria-label="Routing mode" className="grid gap-1">
			<div className="flex flex-wrap items-center gap-x-2 type-tedix-body">
				<Text as="p">
					Routing mode:{" "}
					<strong className="font-medium">{ROUTING_MODE_LABELS[mode]}</strong>,{" "}
					{ROUTING_MODE_SOURCE_COPY[source]}
					{mode === "economy"
						? `. Lowest success rate: ${formatPercent(economySuccessFloor)}`
						: ""}
					.
				</Text>
				<Link variant="plain" href={settingsPagePath("routing")}>
					{pinned ? "Change or remove the pin" : "Change routing mode"}
				</Link>
			</div>
			{pinned ? (
				<Text as="p" tone="secondary">
					This task ignores its project's pin and the organization's mode.
				</Text>
			) : null}
		</section>
	);
}
