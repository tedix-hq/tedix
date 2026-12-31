import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";
import {
	workCreditStop,
	workPlanStop,
} from "@tedix/api-contract/utils/work-credit-stop";
import { WorkCreditStop, WorkPlanStop } from "./work-credit-stop";
import { useEffect, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { SectionDescription } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { WithTooltip } from "@/components/kumo/tooltip";
import { formatRunTime, runOutcome } from "@/components/run-labels";
import { type WorkRunAttempt, WorkRunResult } from "@/components/work-item-run";
import { isLocalSession } from "@/lib/local-inference";
import { settingsPagePath } from "@/lib/os-settings-pages";
import { runnerExecutorName } from "@/lib/runner-names";
import { formatDurationMs, relativeTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { readWorkAttemptTelemetry } from "@/lib/work-attempt-telemetry";
import { resolveOsTenant } from "@/shared/os-tenant";

export function RunHeader({
	run,
	attempt,
	names,
	retryItemId,
}: {
	run: ListWorkAttemptStepsResult;
	attempt?: WorkRunAttempt;
	names?: ReadonlyMap<string, string>;
	/** The task, when this run is its newest and it can start again. */
	retryItemId?: string;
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
	const state = runOutcome(run.live, attempt);
	const start = attempt?.startedAt
		? Date.parse(attempt.startedAt)
		: run.steps[0]?.at;
	const end = attempt?.finishedAt
		? Date.parse(attempt.finishedAt)
		: run.live
			? now
			: run.steps.at(-1)?.at;
	const seconds =
		start !== undefined &&
		end !== undefined &&
		Number.isFinite(start) &&
		Number.isFinite(end)
			? Math.max(0, Math.floor((end - start) / 1000))
			: null;
	const last = run.steps.at(-1)?.at;
	const agent =
		attempt && names?.get(`${attempt.executorType}:${attempt.executorId}`);
	const telemetry = readWorkAttemptTelemetry(attempt);
	const authority = useOsOperationalContext().data?.authority;
	const localEvaluation =
		isLocalSession() &&
		resolveOsTenant(window.location.hostname).kind === "local";
	const canReadRoutingRules =
		!localEvaluation && authority?.permissions.includes("tedis:read");
	const launchedRunner = launch?.[1];
	const runner =
		telemetry.runner ??
		(launchedRunner ? runnerExecutorName(launchedRunner) : undefined);
	const headerFacts: [
		label: string,
		value: string | null | undefined,
		tooltip?: React.ReactNode,
	][] = [
		[
			"Agent",
			agent ?? (attempt?.executorType === "tedi" ? "Tedi" : "External agent"),
		],
		["Agent software", runner],
		["Model", telemetry.modelLabel ?? launch?.[4]],
		["Routing rule", telemetry.routingRule],
		["Computer", launch?.[3]],
		[
			"Elapsed",
			seconds === null
				? undefined
				: seconds < 3600
					? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
					: formatDurationMs(seconds * 1000),
			start === undefined ? undefined : (
				<>
					<span>Started {formatRunTime(start)}</span>
					{attempt?.finishedAt ? (
						<span>Finished {formatRunTime(attempt.finishedAt)}</span>
					) : null}
				</>
			),
		],
		[
			"Last step",
			last === undefined
				? undefined
				: relativeTime(new Date(last).toISOString(), new Date(now)),
			last === undefined ? undefined : formatRunTime(last),
		],
		["Tokens", telemetry.usageLabel],
		["Estimated cost", telemetry.costValueLabel],
		["Expected cost before the run", telemetry.expectedCostLabel],
		["Plan allowance", telemetry.planAllowanceLabel],
	];
	const creditStop = !run.live && workCreditStop(attempt);
	const planStop = workPlanStop(attempt);
	const next =
		run.live || creditStop
			? null
			: attempt?.outcome === "landed_unverified"
				? "Next: check the result once the change is released. A saved change still needs that check."
				: attempt?.outcome === "waiting_on_user"
					? null
					: attempt?.outcome === "succeeded"
						? "Review the result and its supporting records below."
						: run.steps.length || run.messages.length
							? "Next: read the result and the steps below before starting another run."
							: attempt?.summary
								? "Next: read the result before starting another run."
								: "Next: read the task's Activity before starting another run.";
	return (
		<>
			{state ? (
				<SectionDescription role="status">
					<Badge
						variant={
							attempt?.outcome === "failed"
								? "error"
								: attempt?.outcome === "succeeded"
									? "success"
									: "secondary"
						}
					>
						{state}
					</Badge>
				</SectionDescription>
			) : null}
			<dl className="m-0 grid gap-3 type-tedix-body sm:grid-cols-2 lg:grid-cols-3">
				{headerFacts.map(([label, value, tooltip]) => {
					if (!value) return null;
					const fact = (
						<div
							key={label}
							className="min-w-0"
							tabIndex={tooltip ? 0 : undefined}
						>
							<dt className="text-kumo-subtle type-tedix-label">{label}</dt>
							<dd className="m-0 break-words tabular-nums">
								{label === "Routing rule" && canReadRoutingRules ? (
									<Link variant="record" href={settingsPagePath("routing")}>
										{value}
									</Link>
								) : (
									value
								)}
							</dd>
						</div>
					);
					return tooltip ? (
						<WithTooltip key={label} label={tooltip}>
							{fact}
						</WithTooltip>
					) : (
						fact
					);
				})}
				{telemetry.routingReason ? (
					<div className="col-span-full min-w-0">
						<dt className="text-kumo-subtle type-tedix-label">
							Why it was chosen
						</dt>
						<dd className="m-0 break-words">{telemetry.routingReason}</dd>
					</div>
				) : null}
			</dl>
			{creditStop ? (
				<WorkCreditStop
					retryItemId={retryItemId}
					code={creditStop}
					tediId={attempt?.executorId}
					childRunId={attempt?.metadata?.childRunId}
				/>
			) : !run.live && planStop ? (
				<WorkPlanStop code={planStop} />
			) : !run.live && attempt?.summary ? (
				<WorkRunResult text={attempt.summary} />
			) : null}
			{next ? <Text tone="secondary">{next}</Text> : null}
			{!run.live && attempt?.outcome === "waiting_on_user" ? (
				<div>
					<Button
						size="sm"
						render={<Link href="/work?tab=needs-you&type=decisions" />}
					>
						Answer in Decisions
					</Button>
				</div>
			) : null}
		</>
	);
}
