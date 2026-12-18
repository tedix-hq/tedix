import type {
	RepositoryEvent,
	RepositoryObserverConfig,
} from "@tedix/api-contract/schemas/repository-observer";
import {
	CORE_COPY_DEPLOY_SURFACE,
	RELEASE_DEPLOY_SURFACES,
	SHIP_WORKFLOW_DEPLOY_SURFACE,
} from "@tedix/api-contract/schemas/work-run-block";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { createCommitResolver } from "@tedix/db/queries/git-commit-aliases";
import {
	listRepositoryPushObservations,
	type RepositoryPushRecord,
} from "@tedix/db/queries/repository-push-observations";
import {
	listOpenWorkDeployBlockCommits,
	releaseWorkDeployBlocks,
} from "@tedix/db/queries/work-items/deploy-blocks";
import { readKernelRequestPolicy } from "../kernel/request-home-source";
import { repositoryTargetGithubToken } from "../kernel/request-target-readers";
import type { BaseContext } from "../rpc/orpc";

/**
 * Use a registered GitHub credential. A verified Ship receipt can also use
 * the credential for its configured product and Ship repository pair.
 */
async function githubCompareHeaders(
	context: BaseContext,
	orgId: string,
	repository: string,
	productRepository?: string,
) {
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"User-Agent": "Tedix-deploy-blockers",
	};
	try {
		const policy = await readKernelRequestPolicy(context, orgId);
		const targets = policy?.repositoryTargets.filter(
			(t) => t.connectionInstanceId || t.defaultTenantCredential,
		);
		const target =
			targets?.find((t) => t.repository === repository) ??
			targets?.find(
				(t) =>
					t.repository === productRepository && t.shipRepository === repository,
			);
		const token =
			target && (await repositoryTargetGithubToken(context, orgId, target));
		if (token) headers.Authorization = `Bearer ${token}`;
		else
			console.warn("deploy_blocker.compare.unauthenticated", {
				orgId,
				repository,
			});
	} catch (error) {
		console.warn("deploy_blocker.compare.credential_unavailable", {
			orgId,
			repository,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return headers;
}

const PUSH_ANCESTRY_LOOKBACK_MS = 30 * 86_400_000;
const PUSH_ANCESTRY_PAGE = 100;

/**
 * Containment from the observer's own push records when GitHub cannot answer.
 * Every recorded push in the lookback window loads before the walk, so which
 * record answers for a commit never depends on delivery order or page
 * boundaries: an exact head always beats a push that only carries the commit,
 * and the oldest record wins a tie, as it did when each hop was its own query.
 * The walk follows each push's recorded parent head (`beforeSha`) back from the
 * deployed commit. A push lists its commits newest first, so within one push
 * only the commits at or after the deployed one are its ancestors. The walk
 * stops only at a missing record or the lookback; commits it does not reach
 * stay parked, and every stored SHA of a reached commit is released.
 */
async function pushRecordedAncestors(
	context: BaseContext,
	orgId: string,
	projectId: string,
	deployed: string,
	commits: string[],
) {
	const resolver = createCommitResolver(context.db);
	await resolver.resolveMany([deployed, ...commits]);
	const since = new Date(Date.now() - PUSH_ANCESTRY_LOOKBACK_MS).toISOString();
	const byHead = new Map<string, RepositoryPushRecord>();
	const byCommit = new Map<string, RepositoryPushRecord>();
	let before: { createdAt: string; id: string } | undefined;
	for (;;) {
		const page = await listRepositoryPushObservations(context.db, {
			orgId,
			projectId,
			since,
			before,
			limit: PUSH_ANCESTRY_PAGE,
		});
		// Pages run newest first, so the oldest record for a commit is set last.
		for (const row of page) {
			byHead.set(row.sha, row);
			for (const commit of row.commitShas) byCommit.set(commit, row);
		}
		const last = page.at(-1);
		if (!last || page.length < PUSH_ANCESTRY_PAGE) break;
		before = { createdAt: last.createdAt, id: last.id };
	}
	const pushAt = (sha: string) => byHead.get(sha) ?? byCommit.get(sha);
	// Old and rewritten SHAs of one commit can each hold their own blocker.
	const wanted = new Map<string, string[]>();
	for (const commit of commits) {
		const canonical = await resolver.canonicalCommit(commit);
		if (pushAt(canonical))
			wanted.set(canonical, [...(wanted.get(canonical) ?? []), commit]);
	}
	const contained: string[] = [];
	const visited = new Set<string>();
	let cursor: string | null = await resolver.canonicalCommit(deployed);
	while (cursor && wanted.size && !visited.has(cursor)) {
		const at: string = cursor;
		visited.add(at);
		const push = pushAt(at);
		const index = push ? Math.max(push.commitShas.indexOf(at), 0) : 0;
		const ancestors = push ? [at, ...push.commitShas.slice(index)] : [at];
		for (const sha of ancestors) {
			contained.push(...(wanted.get(sha) ?? []));
			wanted.delete(sha);
		}
		cursor = push?.beforeSha ?? null;
	}
	return contained;
}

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

async function releaseJson(
	url: string,
	headers?: Record<string, string>,
): Promise<unknown> {
	const response = await fetch(url, {
		headers,
		redirect: "manual",
		signal: AbortSignal.timeout(5_000),
	});
	if (!response.ok)
		throw new Error(`Release source returned HTTP ${response.status}`);
	return response.json();
}

export async function releaseCoreCopyWaits(
	context: BaseContext,
	orgId: string,
	config: RepositoryObserverConfig,
	now: string,
) {
	if (!config.coreCopyHealthUrl) return;
	const surface = CORE_COPY_DEPLOY_SURFACE;
	const waiting = await listOpenWorkDeployBlockCommits(
		context.db,
		orgId,
		surface,
	);
	if (!waiting.length) return;

	const health = await releaseJson(config.coreCopyHealthUrl, {
		"Cache-Control": "no-cache",
	});
	const sha = isRecord(health) && health.deployedSha;
	if (
		!isRecord(health) ||
		health.ok !== true ||
		health.service !== surface ||
		typeof sha !== "string" ||
		!/^[a-f0-9]{40}$/.test(sha)
	)
		throw new Error("Missing healthy core-copy serving revision");

	// Check that the health SHA belongs to the configured branch even when
	// it is identical to a waiting SHA.
	const headers = await githubCompareHeaders(context, orgId, config.repository);
	const branch = await releaseJson(
		`https://api.github.com/repos/${config.repository}/compare/${sha}...${encodeURIComponent(config.branch)}?per_page=1`,
		headers,
	);
	if (
		!isRecord(branch) ||
		(branch.status !== "ahead" && branch.status !== "identical") ||
		!isRecord(branch.merge_base_commit) ||
		branch.merge_base_commit.sha !== sha
	)
		throw new Error(
			"Core-copy serving revision is outside the configured branch",
		);

	const liveCommits = await containedBlockerCommits(
		context,
		orgId,
		config,
		sha,
		waiting,
	);
	if (liveCommits.length)
		await releaseWorkDeployBlocks(context.db, {
			orgId,
			surface,
			now,
			liveCommits,
		});
}

export async function releaseShipWorkflowWaits(
	context: BaseContext,
	orgId: string,
	event: RepositoryEvent,
	repository: string | undefined,
	summary: unknown,
	now: string,
) {
	// This summary comes from the verified Ship reporting workflow, not from
	// the notifier's own checkout or the certified product candidate.
	if (
		!repository ||
		repository === event.repository ||
		!isRecord(summary) ||
		summary.status !== "completed" ||
		summary.conclusion !== "success" ||
		typeof summary.runId !== "number" ||
		!Number.isSafeInteger(summary.runId) ||
		summary.runId <= 0 ||
		event.evidenceUrl !==
			`https://github.com/${repository}/actions/runs/${summary.runId}` ||
		typeof summary.deployCompletedAt !== "string" ||
		!Number.isFinite(Date.parse(summary.deployCompletedAt)) ||
		!isRecord(summary.shipRevision) ||
		summary.shipRevision.repository !== repository ||
		typeof summary.shipRevision.sha !== "string" ||
		!/^[a-f0-9]{40}$/.test(summary.shipRevision.sha)
	)
		return;
	const surface = SHIP_WORKFLOW_DEPLOY_SURFACE;
	const waiting = await listOpenWorkDeployBlockCommits(
		context.db,
		orgId,
		surface,
	);
	const liveCommits = await containedBlockerCommits(
		context,
		orgId,
		{ repository, productRepository: event.repository },
		summary.shipRevision.sha,
		waiting,
	);
	if (liveCommits.length)
		await releaseWorkDeployBlocks(context.db, {
			orgId,
			surface,
			now,
			liveCommits,
		});
}

async function publishedSourceCommit(
	context: BaseContext,
	orgId: string,
	surface: (typeof RELEASE_DEPLOY_SURFACES)[number],
) {
	let sha: unknown;
	if (surface === "cli") {
		const repository = "tedix-hq/tedix";
		const headers = await githubCompareHeaders(context, orgId, repository);
		const api = `https://api.github.com/repos/${repository}`;
		const refs = await releaseJson(
			`${api}/git/matching-refs/tags/cli-v`,
			headers,
		);
		if (!Array.isArray(refs)) throw new Error("Missing CLI tag list");
		const [latest] = refs
			.filter(
				(tag) =>
					typeof tag?.ref === "string" &&
					/^refs\/tags\/cli-v\d+\.\d+\.\d+$/.test(tag.ref),
			)
			.sort((a, b) => b.ref.localeCompare(a.ref, "en", { numeric: true }));
		if (latest?.object?.type === "tag") {
			// The commits endpoint peels annotated tags to their source commit.
			const commit = await releaseJson(
				`${api}/commits/${latest.ref.slice("refs/tags/".length)}`,
				headers,
			);
			sha = isRecord(commit) ? commit.sha : undefined;
		} else if (latest?.object?.type === "commit") sha = latest.object.sha;
	} else {
		const path = surface === "desktop" ? "desktop" : "desktop/nightly";
		const manifest = await releaseJson(
			`https://downloads.tedix.dev/${path}/latest.json`,
		);
		sha = isRecord(manifest) ? manifest.sourceSha : undefined;
	}
	if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha))
		throw new Error(`Missing published ${surface} commit`);
	return sha;
}

export async function releasePublishedAppWaits(
	context: BaseContext,
	orgId: string,
	event: { repository: string; projectId: string },
	now: string,
) {
	const failed: string[] = [];
	for (const surface of RELEASE_DEPLOY_SURFACES) {
		const waiting = await listOpenWorkDeployBlockCommits(
			context.db,
			orgId,
			surface,
		);
		if (!waiting.length) continue;
		const published = await publishedSourceCommit(
			context,
			orgId,
			surface,
		).catch((error: unknown) => {
			failed.push(surface);
			console.warn("deploy_blocker.release_manifest.failed", {
				orgId,
				surface,
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		});
		if (!published) continue;
		const liveCommits = await containedBlockerCommits(
			context,
			orgId,
			event,
			published,
			waiting,
		);
		if (liveCommits.length)
			await releaseWorkDeployBlocks(context.db, {
				orgId,
				surface,
				now,
				liveCommits,
			});
	}
	if (failed.length)
		throw new Error(`Release lookup failed: ${failed.join(", ")}`);
}

async function containedBlockerCommits(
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
