import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { WorkshopDraftActions } from "@/components/skill-draft-actions";
import {
	describeCertification,
	TERMINAL,
} from "@/components/skill-draft-labels";
import { osApi } from "@/lib/api";
import { errorDetails, errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { runArtifactsQueryOptions } from "@/lib/query-options/runs";
import {
	skillRevisionsQueryOptions,
	skillRunStatusQueryOptions,
	skillRunToolCallsQueryOptions,
	skillRunsQueryOptions,
} from "@/lib/query-options/skills";
import { hasActiveSkillRun } from "@/lib/skill-runs-search";
import { plainChangeMessage } from "@/lib/skill-versions";
import { absoluteTime, relativeTime } from "@/lib/time";

export function ImprovementHistoryRow({ entry }: { entry: SkillEntry }) {
	const adoption = entry.improvementAdoption;
	const quarantineReason =
		entry.lifecycleState === "stale"
			? entry.revisionReasoning
					?.split(/(?:^|\n)Quarantined Skill Workshop proposal: /)
					.slice(1)
					.at(-1)
			: undefined;
	return (
		<Surface className="grid gap-2 p-3 [overflow-wrap:anywhere]">
			<Text as="strong" role="body">
				{adoption
					? `Adopted as revision ${adoption.activatedIntoRevision}`
					: `${entry.title} · ${quarantineReason ? "quarantined" : "not adopted"}`}
			</Text>
			{adoption?.adoptedAt ? (
				<Text role="label" tone="secondary" className="m-0">
					Adopted{" "}
					<time
						dateTime={adoption.adoptedAt}
						title={absoluteTime(adoption.adoptedAt)}
					>
						{relativeTime(adoption.adoptedAt)}
					</time>
				</Text>
			) : null}
			<Text role="label" className="m-0">
				{quarantineReason ??
					plainChangeMessage(adoption?.reason) ??
					entry.summary ??
					entry.description ??
					"No reason recorded."}
			</Text>
			{adoption?.certificationRunId ? (
				<Link href={`/work/runs/${adoption.certificationRunId}`}>
					View passed test run
				</Link>
			) : null}
			<Link href={`/skills/${entry.id}/runs`}>View test runs</Link>
		</Surface>
	);
}

export function SkillWorkflowDraftRow({
	draft,
	baseline,
	onActivated,
}: {
	draft: SkillEntry;
	baseline: SkillEntry;
	onActivated: (revision: number) => void;
}) {
	const queryClient = useQueryClient();
	const stale = draft.sourceRevision !== baseline.revision;
	const runs = useQuery({
		...skillRunsQueryOptions(draft.id, undefined, 5),
		refetchInterval: (query) =>
			hasActiveSkillRun(query.state.data?.runs ?? []) ? 5_000 : false,
	});
	const latest = (runs.data?.runs ?? [])
		.filter((run) => run.skillRevision === draft.revision)
		.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))[0];
	const running = hasActiveSkillRun(runs.data?.runs ?? []);
	const run = useQuery({
		...skillRunStatusQueryOptions(latest?.id ?? ""),
		enabled: Boolean(latest),
		refetchInterval: (query) =>
			query.state.data && !TERMINAL.has(query.state.data.status)
				? 5_000
				: false,
	});
	const finished = Boolean(run.data && TERMINAL.has(run.data.status));
	const artifacts = useQuery({
		...runArtifactsQueryOptions(latest?.id ?? ""),
		enabled: finished,
	});
	const toolCalls = useQuery({
		...skillRunToolCallsQueryOptions(latest?.id ?? ""),
		enabled: finished,
	});
	const testReads = [
		{ query: runs, title: "Test runs could not be loaded" },
		...(latest ? [{ query: run, title: "Test run could not be loaded" }] : []),
		...(finished
			? [
					{ query: artifacts, title: "Test records could not be loaded" },
					{ query: toolCalls, title: "Test calls could not be loaded" },
				]
			: []),
	];
	const failedRead = testReads.find(({ query }) => query.isError);
	const loadingTest = testReads.some(({ query }) => query.isPending);
	const verdict = describeCertification(
		run.data,
		artifacts.data?.artifacts,
		toolCalls.data?.toolCalls,
	);
	const refresh = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skillRuns() }),
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() }),
			queryClient.invalidateQueries({
				queryKey: skillRevisionsQueryOptions(baseline.id).queryKey,
			}),
		]);
	const test = useMutation({
		mutationFn: () =>
			osApi.skills.runWorkflow({
				skillId: draft.id,
				tediId: draft.tediId ?? baseline.tediId ?? "",
				certification: true,
				confirmDestructive: true,
				idempotencyKey: crypto.randomUUID(),
				reason: `Test run of draft ${draft.id} from the Tedix OS versions page`,
			}),
		onSuccess: refresh,
	});
	const activate = useMutation({
		mutationFn: () =>
			osApi.skills.activateWorkflowImprovement({
				id: draft.id,
				certificationRunId: latest!.id,
				reason: "Adopted on the skill's Versions tab after a passed test",
			}),
		onSuccess: (result) => {
			onActivated(result.baseline.revision);
			return refresh();
		},
	});
	const reject = useMutation({
		mutationFn: () =>
			osApi.skills.rejectWorkshop({
				id: draft.id,
				reason: "Rejected from the skill improvements review",
			}),
		onSuccess: refresh,
	});
	const busy = test.isPending || activate.isPending || reject.isPending;
	const testActionsDisabled =
		busy || running || Boolean(failedRead) || loadingTest;
	const alertVariant =
		verdict.state === "passed"
			? "info"
			: verdict.state === "none" || verdict.state === "running"
				? "default"
				: "warning";
	return (
		<Surface
			className="grid gap-2 p-3 [overflow-wrap:anywhere]"
			aria-label={`Draft ${draft.title}`}
		>
			<div className="flex flex-wrap items-center gap-2">
				<Text as="strong" role="body">
					{draft.title}
				</Text>
				<Badge variant="secondary">
					Based on revision {draft.sourceRevision ?? "unknown"}
				</Badge>
				{stale ? <Badge variant="outline">Out of date</Badge> : null}
			</div>
			{draft.revisionReasoning ? (
				<Text role="label" tone="secondary" className="m-0">
					{plainChangeMessage(draft.revisionReasoning.split("\n")[0])}
				</Text>
			) : null}
			{activate.isSuccess ? null : failedRead ? (
				<LoadError
					title={failedRead.title}
					error={failedRead.query.error}
					onRetry={() => void failedRead.query.refetch()}
					retrying={failedRead.query.isFetching}
				/>
			) : stale ? (
				<Alert variant="warning">
					<AlertTitle>This draft cannot be adopted</AlertTitle>
					<AlertDescription>
						It was based on revision {draft.sourceRevision ?? "unknown"}, but
						the current version is now revision {baseline.revision}. Make a new
						draft from the current version.
					</AlertDescription>
				</Alert>
			) : loadingTest ? (
				<Text role="label" tone="secondary" className="m-0">
					Loading test information…
				</Text>
			) : (
				<Alert variant={alertVariant}>
					<AlertTitle>{verdict.title}</AlertTitle>
					<AlertDescription>{verdict.detail}</AlertDescription>
				</Alert>
			)}
			{test.isError ? (
				<Text role="label" tone="error" className="m-0">
					Test could not start: {errorMessage(test.error)}
				</Text>
			) : null}
			{activate.isError ? (
				<Text role="label" tone="error" className="m-0">
					Could not adopt: {errorMessage(activate.error)}
					{errorDetails(activate.error).map((line) => (
						<span key={line} className="block">
							{line}
						</span>
					))}
				</Text>
			) : null}
			<Link href={`/skills/${draft.id}/runs`}>View test runs</Link>
			{reject.isError ? (
				<Text role="label" tone="error">
					Could not reject: {errorMessage(reject.error)}
				</Text>
			) : null}
			<div className="flex flex-wrap gap-2">
				{!stale && !activate.isSuccess ? (
					<>
						<Button
							size="sm"
							variant="outline"
							disabled={testActionsDisabled || verdict.state === "running"}
							onClick={() => test.mutate()}
						>
							{test.isPending
								? "Starting test…"
								: verdict.state === "none"
									? "Test"
									: "Test again"}
						</Button>
						<Button
							size="sm"
							disabled={testActionsDisabled || verdict.state !== "passed"}
							onClick={() => activate.mutate()}
						>
							{activate.isPending ? "Adopting…" : "Adopt"}
						</Button>
					</>
				) : null}
				{draft.tediId && !activate.isSuccess ? (
					<WorkshopDraftActions
						draft={draft}
						disabled={busy || running || verdict.state === "running"}
						refresh={refresh}
					/>
				) : null}
				<Button
					size="sm"
					variant="ghost"
					disabled={busy || running || verdict.state === "running"}
					onClick={() => reject.mutate()}
				>
					{reject.isPending ? "Rejecting…" : "Reject draft"}
				</Button>
			</div>
		</Surface>
	);
}
