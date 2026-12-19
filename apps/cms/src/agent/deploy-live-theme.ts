import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getCmsSiteById } from "@tedix/db/queries/cms-sites/records";
import {
	listOpenWorkDeployBlockCommits,
	releaseWorkDeployBlocks,
} from "@tedix/db/queries/work-items/deploy-blocks";
import type { AppBindings } from "../types";
import { themeArtifactRepoName } from "./theme-artifact-repo";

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
	const waiting = new Set(
		await listOpenWorkDeployBlockCommits(db, orgId, surface),
	);
	if (!waiting.size) return;
	const liveCommits = [commit];
	waiting.delete(commit);
	if (waiting.size && env.ARTIFACTS) {
		const repo = await env.ARTIFACTS.get(themeArtifactRepoName(orgSlug));
		for (let offset = 0; waiting.size; offset += 100) {
			const commits = await repo.log({
				ref: commit,
				limit: 100,
				offset,
			});
			for (const { hash } of commits)
				if (waiting.delete(hash)) liveCommits.push(hash);
			if (commits.length < 100) break;
		}
	}
	await releaseWorkDeployBlocks(db, {
		orgId,
		surface,
		liveCommits,
		now: new Date().toISOString(),
	});
}
