import {
	recordTenantBundleSourceCommit,
	type TenantBundleSourceRevision,
} from "@tedix/provisioning/cms";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import type { CmsSandbox } from "../sandbox";
import { THEME_SOURCE_MANIFEST_PATH } from "../template-policy";
import type { AppBindings } from "../types";
import { isPathEditable } from "./constraints";
import { stagingThemeSourceKey } from "./deploy-staging";
import {
	digestEditableThemeSource,
	listEditablePaths,
} from "./source-provenance";
import { listRepoFiles } from "./starter-source";
import {
	ARTIFACTS_ZERO_OID,
	commitRepoFiles,
	refHead,
} from "./theme-artifact-commit";
import {
	openThemeArtifactRepo,
	themeArtifactRemote,
} from "./theme-artifact-repo";

interface StagedThemeSource {
	templateSlug: string;
	files: Record<string, string>;
}

/**
 * Keep the editable files a deploy without a commit was built from. The builder
 * that holds them can restart before the new version passes its health check.
 */
export async function stageDeployedThemeSource(input: {
	sandbox: Pick<CmsSandbox, "listFiles" | "readFile">;
	bucket: R2Bucket;
	orgSlug: string;
	stagingAttemptId: string;
	templateSlug: string;
	workspace: string;
}): Promise<void> {
	const { sandbox, templateSlug, workspace } = input;
	const files: Record<string, string> = {};
	for (const path of await listEditablePaths(
		sandbox,
		workspace,
		templateSlug,
	)) {
		const { content } = await sandbox.readFile(`${workspace}/${path}`, {
			encoding: "none",
		});
		try {
			files[path] = new TextDecoder("utf-8", { fatal: true }).decode(content);
		} catch {
			// The theme repository's read and commit tools handle text only.
			console.warn("cms.deploy.theme-source-not-text", { path });
			return;
		}
	}
	// Without its manifest a commit cannot be opened again.
	if (!files[THEME_SOURCE_MANIFEST_PATH]) return;
	await input.bucket.put(
		stagingThemeSourceKey(input.orgSlug, input.stagingAttemptId),
		JSON.stringify({ templateSlug, files } satisfies StagedThemeSource),
	);
}

/**
 * Commit the source of a healthy version that was deployed without a commit to
 * the site's theme repository, and name that commit on the version. From then
 * on the theme survives a builder restart, and deploys must name a commit.
 * Returns null when no source was staged. Safe to repeat.
 */
export async function saveDeployedThemeSource(input: {
	env: AppBindings;
	orgSlug: string;
	stagingAttemptId: string;
	published: {
		version: number;
		etag: string;
		sourceRevision: TenantBundleSourceRevision;
	};
}): Promise<string | null> {
	const { env, orgSlug, published } = input;
	if (!env.ARTIFACTS) return null;
	const object = await env.SITE_BUILDER_STORAGE.get(
		stagingThemeSourceKey(orgSlug, input.stagingAttemptId),
	);
	if (!object) return null;
	const { templateSlug, files } = await object.json<StagedThemeSource>();
	const { digest } = await digestEditableThemeSource(
		{
			listFiles: async () =>
				Object.keys(files).map((relativePath) => ({
					type: "file",
					relativePath,
				})),
			readFile: async (path) => {
				const content = files[path.slice(1)]!;
				return { content, size: content.length };
			},
		},
		templateSlug,
		"",
	);
	if (digest !== published.sourceRevision.value)
		throw new Error("Staged theme source is not the published source");

	const { repo } = await openThemeArtifactRepo(env.ARTIFACTS, orgSlug);
	// An existing main keeps its history; its new head is exactly the live theme.
	const head = await refHead(repo, "main");
	const removed = head
		? [...(await listRepoFiles(repo, head)).keys()].filter(
				(path) =>
					isPathEditable(path, templateSlug) && !Object.hasOwn(files, path),
			)
		: [];
	const result = await commitRepoFiles({
		repo,
		remote: themeArtifactRemote(env.CF_ACCOUNT_ID, orgSlug),
		ref: "main",
		baseCommit: head,
		expectedOldOid: head ?? ARTIFACTS_ZERO_OID,
		files: [
			...Object.entries(files).map(([path, content]) => ({ path, content })),
			...removed.map((path) => ({ path, delete: true as const })),
		],
		message: `Save the theme deployed as v${published.version}`,
	});
	if ("conflict" in result)
		throw new Error("Theme repository main moved while saving the live theme");
	await recordTenantBundleSourceCommit(coreQueryDb(env), {
		slug: orgSlug,
		version: published.version,
		etag: published.etag,
		from: published.sourceRevision,
		commit: result.commit,
	});
	return result.commit;
}
