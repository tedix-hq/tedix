import * as z from "zod";
import { TEMPLATE_SNAPSHOTS } from "../template-snapshot";
import {
	assertSiteMatchesStarter,
	normalizeCmsTemplateSlug,
} from "../template-policy";
import { themeArtifactRepoName } from "./theme-artifact-repo";
import {
	ensureStarterRepoCurrent,
	readRepoText,
	type StarterChangeset,
} from "./starter-source";
import type { SiteBuilderToolContext } from "./tools-shared";

export const commitSha = z.string().regex(/^[a-f0-9]{40}$/);
const MAX_LISTED_CHANGES = 200;

function starterUpstreamRevision(templateSlug: string): string | undefined {
	const raw = TEMPLATE_SNAPSHOTS[templateSlug]?.["src/theme-release.json"];
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as { upstreamStarterRevision?: unknown };
		return typeof parsed.upstreamStarterRevision === "string"
			? parsed.upstreamStarterRevision
			: undefined;
	} catch {
		return undefined;
	}
}

export async function starterRepos(ctx: SiteBuilderToolContext) {
	if (!ctx.artifacts) {
		throw new Error("CMS Artifacts binding is unavailable on this Worker");
	}
	const templateSlug = normalizeCmsTemplateSlug(ctx.templateSlug);
	const starter = await ensureStarterRepoCurrent({
		artifacts: ctx.artifacts,
		accountId: ctx.artifactsAccountId,
		namespace: ctx.artifactsNamespace,
		templateSlug,
		tedixCommit: ctx.gitSha,
		upstreamStarterRevision: starterUpstreamRevision(templateSlug),
	});
	const siteRepo = await ctx.artifacts.get(themeArtifactRepoName(ctx.orgSlug));
	const [siteCommit] = await siteRepo.log({ ref: "main", limit: 1 });
	if (!siteCommit || !/^[a-f0-9]{40}$/.test(siteCommit.hash)) {
		throw new Error(
			`Theme repo for ${ctx.orgSlug} has no main commit; provision it first`,
		);
	}
	await assertSiteMatchesStarter(
		templateSlug,
		async (path) =>
			(await readRepoText(siteRepo, siteCommit.hash, path)) !== null,
	);
	return {
		templateSlug,
		starterRepo: starter.repo,
		starterHead: starter.head,
		siteRepo,
		siteHead: siteCommit.hash,
	};
}

export function trimChangeset(changeset: StarterChangeset) {
	return {
		...changeset,
		changes: changeset.changes.slice(0, MAX_LISTED_CHANGES),
		truncated: changeset.changes.length > MAX_LISTED_CHANGES,
	};
}
