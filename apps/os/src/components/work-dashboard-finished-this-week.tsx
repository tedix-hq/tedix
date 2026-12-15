import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { WorkDashboardScope } from "@tedix/api-contract/schemas/os-work-dashboard";
import { Link } from "@/components/kumo/link";
import { SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";
import { REFRESH_MS, WorkLink } from "./work-dashboard-shared";
import { WorkListSkeleton, WorkReadFailure } from "./work-surface-primitives";

const WEEK_MS = 7 * 24 * 60 * 60 * 1_000;

export function finishedWorkQueryOptions(
	scope: WorkDashboardScope,
	now: number,
) {
	return osQuery.workItems.list.queryOptions({
		input: {
			disposition: "completed",
			changedSince: new Date(
				Math.floor(now / REFRESH_MS) * REFRESH_MS - WEEK_MS,
			).toISOString(),
			sortBy: "completion",
			includeCommitProof: true,
			limit: 20,
			...(scope.kind === "project" || scope.kind === "epic"
				? { projectId: scope.projectId }
				: {}),
			...(scope.kind === "epic" ? { epicId: scope.epicId } : {}),
			...(scope.kind === "goal" ? { objectiveId: scope.objectiveId } : {}),
		},
	});
}

export function FinishedThisWeek({
	options,
}: {
	options: ReturnType<typeof finishedWorkQueryOptions>;
}) {
	const recent = useQuery({ ...options, placeholderData: keepPreviousData });
	return (
		<section aria-labelledby="dash-finished" className="grid gap-2">
			<SectionTitle id="dash-finished">Finished this week</SectionTitle>
			{recent.isPending ? (
				<WorkListSkeleton rows={3} label="Reading completed Work" />
			) : recent.isError ? (
				<WorkReadFailure
					title="Completed Work could not be read"
					error={recent.error}
					onRetry={() => recent.refetch()}
				/>
			) : recent.data.data.length ? (
				<ol className="grid gap-2">
					{recent.data.data.map(({ id, title, latestAttempt }) => {
						const proof = latestAttempt?.commitProof;
						return (
							<li key={id} className="grid gap-0.5">
								<WorkLink id={id} title={title} />
								{proof && (
									<div className="flex flex-wrap gap-x-3 gap-y-1">
										{proof.shas.map((sha) => (
											<Link
												key={sha}
												href={
													proof.repository
														? `https://github.com/${proof.repository}/commit/${sha}`
														: `https://github.com/search?q=hash%3A${sha}&type=commits`
												}
												target="_blank"
												rel="noreferrer"
												className="break-all font-mono type-tedix-caption"
											>
												{sha}
											</Link>
										))}
									</div>
								)}
							</li>
						);
					})}
				</ol>
			) : (
				<Text tone="secondary">No Work finished here in the last 7 days.</Text>
			)}
		</section>
	);
}
