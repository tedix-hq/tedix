import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getCmsSiteById } from "@tedix/db/queries/cms-sites/records";
import {
	listOpenWorkDeployBlockCommits,
	releaseWorkDeployBlocks,
} from "@tedix/db/queries/work-items/deploy-blocks";
import type { ThemeCommitRelease } from "@tedix/api-contract/schemas/site-versions";
import { listTenantBundleVersions } from "@tedix/provisioning/cms";
import type { AppBindings } from "../types";
import { themeArtifactRepoName } from "./theme-artifact-repo";
import {
	cmsThemeArtifactCommitStatusKey,
	type ThemeArtifactSeedOutput,
} from "./tools-shared";

/** The wanted commits that `head` contains, read from the tenant's theme repo. */
async function containedThemeCommits(
	env: AppBindings,
	orgSlug: string,
	head: string,
	wanted: Iterable<string>,
): Promise<string[]> {
	const missing = new Set(wanted);
	const found = missing.delete(head) ? [head] : [];
	if (!missing.size || !env.ARTIFACTS) return found;
	const repo = await env.ARTIFACTS.get(themeArtifactRepoName(orgSlug));
	for (let offset = 0; missing.size; offset += 100) {
		const commits = await repo.log({ ref: head, limit: 100, offset });
		for (const { hash } of commits) if (missing.delete(hash)) found.push(hash);
		if (commits.length < 100) break;
	}
	return found;
}

/** A stored theme commit receipt, and the active version that contains its commit. */
export async function readThemeCommitRelease(
	env: AppBindings,
	orgSlug: string,
	jobId: string,
): Promise<ThemeCommitRelease> {
	const object = await env.SITE_BUILDER_STORAGE.get(
		cmsThemeArtifactCommitStatusKey(orgSlug, jobId),
	);
	const stored = object ? await object.json<ThemeArtifactSeedOutput>() : null;
	const commit = stored?.seed?.commit;
	if (
		stored?.status !== "complete" ||
		stored.seed?.committed !== true ||
		typeof commit !== "string" ||
		!stored.startedAt
	)
		return { receipt: null, activeVersion: null };
	const active = (
		await listTenantBundleVersions(
			{ bundlesBucket: env.BUNDLES_BUCKET, platformDb: coreQueryDb(env) },
			orgSlug,
		)
	).find((version) => version.isActive);
	const source = active?.sourceRevision;
	const live =
		source?.kind === "artifacts_commit" &&
		(await containedThemeCommits(env, orgSlug, source.value, [commit])).length >
			0;
	return {
		receipt: { commit, committedAt: stored.startedAt },
		activeVersion: live ? active!.version : null,
	};
}

/**
 * Release Work deploy blocks that wait on the theme commit now live, or on
 * any of its ancestors in the tenant's Artifacts theme repo.
 */
export async function releaseLiveThemeDeployBlocks(input: {
	env: AppBindings;
	siteId: string;
	orgSlug: string;
	commit: string;
}): Promise<void> {
	const { env, siteId, orgSlug, commit } = input;
	const db = coreQueryDb(env);
	const site = await getCmsSiteById(db, siteId);
	if (!site || site.slug !== orgSlug)
		throw new Error("Published CMS site unavailable");
	const orgId = site.organizationId;
	const surface = `${orgSlug} cms theme`;
	const waiting = await listOpenWorkDeployBlockCommits(db, orgId, surface);
	if (!waiting.length) return;
	const liveCommits = [
		...new Set([
			commit,
			...(await containedThemeCommits(env, orgSlug, commit, waiting)),
		]),
	];
	await releaseWorkDeployBlocks(db, {
		orgId,
		surface,
		liveCommits,
		now: new Date().toISOString(),
	});
}
