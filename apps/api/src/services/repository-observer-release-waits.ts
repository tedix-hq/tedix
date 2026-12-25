import type {
	RepositoryEvent,
	RepositoryObserverConfig,
} from "@tedix/api-contract/schemas/repository-observer";
import {
	CORE_COPY_DEPLOY_SURFACE,
	RELEASE_DEPLOY_SURFACES,
	SERVING_REVISION_SURFACES,
	SHIP_WORKFLOW_DEPLOY_SURFACE,
} from "@tedix/api-contract/schemas/work-run-block";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	listOpenLiveReviewCommits,
	listOpenWorkDeployBlockCommits,
	recordLiveReviewRevision,
	releaseWorkDeployBlocks,
} from "@tedix/db/queries/work-items/deploy-blocks";
import type { BaseContext } from "../rpc/orpc";
import { readTedixDeployment } from "./deployed-revisions";
import { containedBlockerCommits } from "./repository-observer-deploy";
import { githubCompareHeaders } from "./repository-observer-github";

export async function releaseServingRevisionWaits(
	context: BaseContext,
	orgId: string,
	event: RepositoryEvent,
	now: string,
) {
	let deployment: Awaited<ReturnType<typeof readTedixDeployment>> | undefined;
	const reviewing = await listOpenLiveReviewCommits(context.db, orgId);
	for (const surface of SERVING_REVISION_SURFACES) {
		if (event.surface !== "all" && event.surface !== surface) continue;
		const waiting = await listOpenWorkDeployBlockCommits(
			context.db,
			orgId,
			surface,
			true,
			event.kind === "release_check",
		);
		const reviewed = reviewing.get(surface);
		if (!waiting.length && !reviewed) continue;
		deployment ??= await readTedixDeployment(context.env);
		const sha = deployment.surfaces.find((row) => row.surface === surface)?.sha;
		if (!sha) continue;
		const liveCommits = await containedBlockerCommits(
			context,
			orgId,
			event,
			sha,
			[...new Set([...waiting, ...(reviewed ?? [])])],
		);
		if (reviewed)
			await recordLiveReviewRevision(context.db, {
				orgId,
				surface,
				repository: event.repository,
				sha,
				at: deployment.readAt,
				liveCommits,
			});
		if (waiting.length && liveCommits.length)
			await releaseWorkDeployBlocks(context.db, {
				orgId,
				surface,
				repository: event.repository,
				servingRevision: true,
				servingSha: sha,
				liveReviewsOnly: event.kind === "release_check",
				now,
				liveCommits,
			});
	}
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
			repository: config.repository,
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
			repository,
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
				repository: event.repository,
				now,
				liveCommits,
			});
	}
	if (failed.length)
		throw new Error(`Release lookup failed: ${failed.join(", ")}`);
}
