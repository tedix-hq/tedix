import { type ReactNode, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ActivityFeedConfig } from "@tedix/api-contract/schemas/os-activity-feed";
import { plainFeedText } from "@tedix/api-contract/utils/activity-feed-text";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { runningCount, useRunningWork } from "@/lib/running-work";
import { lastStepSentence } from "@/lib/running-work-step";
import { workRefreshOptions } from "@/lib/work-refresh";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useWorkPrincipalNames } from "./work-operations-shared";
import { WorkActorAvatar } from "./work-actor-avatar";
import { workActorReference } from "@/lib/work-actor";
import { workPrincipalTooltip } from "@/lib/work-display";
import { WorkListSkeleton, WorkReadFailure } from "./work-surface-primitives";
import { Card, CardContent, CardHeader, CardTitle } from "./kumo/card";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "./kumo/collapsible";
import { Button } from "./kumo/button";
import { Link } from "./kumo/link";
import { Text } from "./kumo/text";
import { ActivityHarnessScorecard } from "./activity-harness-scorecard";
import { Badge } from "./kumo/badge";
import { runnerHealthProblems } from "@/lib/harness-scorecard";

/** Uses the same running list as Home and the Work overview. */
export function ActivityRunningNow({
	config,
	projectId,
	followedProjects,
	children,
}: {
	config: ActivityFeedConfig;
	projectId?: string;
	followedProjects?: string[];
	children?: ReactNode;
}) {
	const projectIds = projectId
		? [projectId]
		: config.scope === "organization"
			? followedProjects
			: [...new Set(config.projects.map((project) => project.id))];
	const running = useRunningWork(projectIds);
	const { rows, error } = running;
	const [scorecard, setScorecard] = useState(false);
	const health = useQuery({
		...dispatcherHealthQueryOptions(),
		enabled: scorecard,
		...workRefreshOptions,
	});
	const [now, setNow] = useState(() => new Date());
	useEffect(() => {
		const timer = setInterval(() => setNow(new Date()), 15_000);
		return () => clearInterval(timer);
	}, []);
	const names = useWorkPrincipalNames(rows[0]?.attempt.orgId);
	const [expanded, setExpanded] = useState(false);
	const reports = health.data?.data ?? [];
	const healthFailed = health.isError || health.failureCount > 0;
	return (
		<>
			<Card aria-label="Running now" className="my-4 min-w-0">
				<CardHeader>
					<CardTitle className="flex items-center gap-2">
						Running now
						{running.ready && (
							<Badge variant="success" className="tabular-nums">
								{runningCount(running)}
							</Badge>
						)}
					</CardTitle>
				</CardHeader>
				<CardContent className="grid min-w-0 gap-3">
					{error && (
						<WorkReadFailure
							title="Could not load running work"
							error={error}
							onRetry={running.refetch}
							retrying={running.fetching}
						/>
					)}
					{rows.length > 0 ? (
						<ul aria-label="Active work" className="grid min-w-0 gap-3">
							{(expanded ? rows : rows.slice(0, 5)).map((row) => {
								const { attempt, workItem, lastStep } = row;
								const actor = workActorReference(
									attempt.executorType,
									attempt.executorId,
									attempt.metadata,
									attempt.externalSessionKey,
								);
								const who = runnerName(
									actor.harness,
									attempt.executorType,
									workPrincipalTooltip(
										attempt.executorType,
										attempt.executorId,
										names,
									),
								);
								return (
									<li
										key={workItem.id}
										className="flex min-w-0 items-center gap-3"
									>
										<WorkActorAvatar actor={actor} name={who} />
										<div className="grid min-w-0 flex-1">
											<Link
												variant="record"
												href={`/work/items/${workItem.id}`}
												className="min-h-0 min-w-0 max-w-full justify-self-start"
											>
												<span className="line-clamp-2 min-w-0 break-words">
													{plainFeedText(workItem.title) || workItem.title}
												</span>
											</Link>
											<Text role="caption" tone="secondary">
												{[
													who,
													STATE_LABEL[attempt.runtimeState],
													runningFor(attempt.startedAt, now.getTime()),
												]
													.filter(Boolean)
													.join(" · ")}
											</Text>
											<Text
												role="caption"
												tone="secondary"
												className="line-clamp-2 wrap-anywhere"
											>
												{lastStepSentence(lastStep)}
												{lastStep && (
													<>
														{" · "}
														<time
															dateTime={new Date(lastStep.at).toISOString()}
														>
															{relativeTime(
																new Date(lastStep.at).toISOString(),
																now,
															)}
														</time>
													</>
												)}
											</Text>
										</div>
									</li>
								);
							})}
						</ul>
					) : error ? null : running.pending ? (
						<WorkListSkeleton label="Loading running work" />
					) : (
						<Text tone="secondary">Nothing is running now.</Text>
					)}
					{rows.length > 5 && (
						<Button
							className="justify-self-start"
							size="sm"
							variant="ghost"
							onClick={() => setExpanded(!expanded)}
						>
							{expanded ? "Show fewer" : `Show all ${runningCount(running)}`}
						</Button>
					)}
					{error && rows.length > 0 && (
						<Text tone="secondary">
							Showing the last update. Current activity may have changed.
						</Text>
					)}
					{running.more && (
						<Link href="/work?tab=in-progress&show=running">
							More running work
						</Link>
					)}
					{/* Runner statistics are for whoever operates the runners; they load on request. */}
					<Collapsible open={scorecard} onOpenChange={setScorecard}>
						<CollapsibleDefaultTrigger>
							Agent scorecard · Last 24 h
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							{!healthFailed && health.data && (
								<RunnerProblems
									problems={runnerHealthProblems(reports, now.getTime())}
									now={now}
								/>
							)}
							{healthFailed && (
								<WorkReadFailure
									title="Computer status unavailable"
									error={health.error ?? health.failureReason}
									onRetry={() => health.refetch()}
									retrying={health.isFetching}
								/>
							)}

							{scorecard && (
								<ActivityHarnessScorecard scopes={projectIds ?? [undefined]} />
							)}
						</CollapsibleDefaultContent>
					</Collapsible>
				</CardContent>
			</Card>
			{(!running.pending || running.paused) && children}
		</>
	);
}

/** Shows nothing while every runner and the supervisor are reporting. */
function RunnerProblems({
	problems,
	now,
}: {
	problems: ReturnType<typeof runnerHealthProblems>;
	now: Date;
}) {
	const { notRunning, supervisorSilent, silentSince } = problems;
	if (!notRunning.length && !supervisorSilent && !silentSince) return null;
	return (
		<div
			aria-label="Computer problems"
			className="flex flex-wrap items-center gap-1.5"
		>
			{notRunning.map((runner) => (
				<Badge key={runner} variant="error">
					{runner} not running
				</Badge>
			))}
			{supervisorSilent && (
				<Badge variant="warning">Host agent not reporting</Badge>
			)}
			{silentSince && (
				<Badge variant="warning">
					No computer report since{" "}
					<time dateTime={silentSince} title={absoluteTime(silentSince)}>
						{relativeTime(silentSince, now)}
					</time>
				</Badge>
			)}
		</div>
	);
}

const STATE_LABEL: Partial<Record<string, string>> = {
	queued: "Waiting to start",
	waiting: "Waiting",
	retrying: "Trying again",
};

const TOOL_NAMES: Record<string, string> = {
	"claude-code": "Claude Code",
	claude: "Claude",
	codex: "Codex",
	cursor: "Cursor",
	antigravity: "Antigravity",
	devin: "Devin",
	opencode: "OpenCode",
};

/** The tool's own name, never the machine or account it runs under. */
function runnerName(
	harness: string | null | undefined,
	executorType: string,
	principal: string,
) {
	if (harness && TOOL_NAMES[harness]) return TOOL_NAMES[harness];
	if (executorType === "tedi" && principal !== "Tedi") return principal;
	return principal.replace(/\s*\([^()]*@[^()]*\)\s*$/, "") || principal;
}

function runningFor(startedAt: string, now: number) {
	const minutes = Math.floor((now - Date.parse(startedAt)) / 60_000);
	if (!Number.isFinite(minutes) || minutes < 1) return "Just started";
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} h`;
	const days = Math.floor(hours / 24);
	return days === 1 ? "1 day" : `${days} days`;
}
