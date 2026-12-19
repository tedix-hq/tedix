import { listOpenWorkDeployBlockCommits } from "@tedix/db/queries/work-items/deploy-blocks";
import type { BaseContext } from "../rpc/orpc";
import { githubCompareHeaders } from "./repository-observer-github";
import { pushRecordedAncestors } from "./repository-observer-push-ancestry";

/**
 * Deploy blockers name the commit a run landed; Ship deploys the main head.
 * A blocker is released when GitHub shows its commit is an ancestor of (or
 * equal to) the deployed commit. Every open blocker commit is checked, a
 * round of comparisons at a time. The commits GitHub lists between a
 * contained commit and the deployed head are contained too, so one
 * comparison usually settles many blockers. A failed comparison is logged
 * with its status and falls back to the observer's recorded pushes; a commit
 * neither source places under the deployed head stays parked.
 */
export async function deployedBlockerCommits(
	context: BaseContext,
	orgId: string,
	event: {
		repository: string;
		projectId: string;
		sha?: string;
		surface: string;
	},
) {
	const deployed = event.sha;
	if (!deployed || !/^[a-f0-9]{40}$/.test(deployed)) return [];
	return containedBlockerCommits(
		context,
		orgId,
		event,
		deployed,
		await listOpenWorkDeployBlockCommits(context.db, orgId, event.surface),
	);
}

export async function containedBlockerCommits(
	context: BaseContext,
	orgId: string,
	event: { repository: string; projectId?: string; productRepository?: string },
	deployed: string,
	blockerCommits: readonly string[],
) {
	const pending = new Set(blockerCommits);
	const contained = pending.delete(deployed) ? [deployed] : [];
	if (!pending.size) return contained;
	const headers = await githubCompareHeaders(
		context,
		orgId,
		event.repository,
		event.productRepository,
	);
	const unanswered = new Set<string>();
	while (pending.size) {
		const round = [...pending].slice(0, 10);
		for (const commit of round) pending.delete(commit);
		const results = await Promise.all(
			round.map(async (commit) => {
				try {
					const response = await fetch(
						`https://api.github.com/repos/${event.repository}/compare/${commit}...${deployed}?per_page=100`,
						{
							headers,
							// The deployed Worker supports manual redirects. Reject the
							// non-2xx response below without forwarding the credential.
							redirect: "manual",
							signal: AbortSignal.timeout(10_000),
						},
					);
					if (!response.ok) {
						const rateLimitRemaining = response.headers.get(
							"x-ratelimit-remaining",
						);
						console.warn(
							`deploy_blocker.compare.failed status=${response.status} rateLimitRemaining=${rateLimitRemaining ?? "unknown"}`,
							{
								orgId,
								repository: event.repository,
								commit,
								deployed,
								status: response.status,
								rateLimitRemaining,
							},
						);
						unanswered.add(commit);
						return [];
					}
					const result = (await response.json()) as {
						status?: string;
						merge_base_commit?: { sha?: string };
						commits?: { sha?: string }[];
					};
					if (
						!["ahead", "identical"].includes(result.status ?? "") ||
						result.merge_base_commit?.sha !== commit
					)
						return [];
					return [
						commit,
						...(result.commits ?? []).flatMap((c) =>
							typeof c.sha === "string" ? [c.sha] : [],
						),
					];
				} catch (error) {
					console.warn("deploy_blocker.compare.failed", {
						orgId,
						repository: event.repository,
						commit,
						deployed,
						error: error instanceof Error ? error.message : String(error),
					});
					unanswered.add(commit);
					return [];
				}
			}),
		);
		for (const commit of results.flat())
			if (pending.delete(commit) || round.includes(commit))
				contained.push(commit);
	}
	for (const commit of contained) unanswered.delete(commit);
	if (unanswered.size && event.projectId)
		try {
			contained.push(
				...(await pushRecordedAncestors(
					context,
					orgId,
					event.projectId,
					deployed,
					[...unanswered],
				)),
			);
		} catch (error) {
			console.warn("deploy_blocker.push_ancestry.failed", {
				orgId,
				repository: event.repository,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	return [...new Set(contained)];
}
