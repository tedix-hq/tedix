import type { ArtifactsBinding } from "../types";

export function themeArtifactRepoName(orgSlug: string): string {
	return `cms-theme-${orgSlug}`;
}

export const THEME_ARTIFACTS_NAMESPACE = "tedix-prod";

/**
 * HTTPS Git remote of a tenant's theme repository, built from the account and
 * namespace. Never read `remote` off a repo handle: over the remote Artifacts
 * binding that property access is dispatched as an RPC method the stub does
 * not implement, so every `theme_deploy({ sourceCommit })` failed in preflight
 * with `The RPC receiver does not implement the method "remote"`.
 */
export function themeArtifactRemote(
	accountId: string,
	orgSlug: string,
	namespace: string = THEME_ARTIFACTS_NAMESPACE,
): string {
	return `https://${accountId}.artifacts.cloudflare.net/git/${namespace}/${themeArtifactRepoName(orgSlug)}.git`;
}

export function isArtifactsNotFound(error: unknown): boolean {
	return /not.?found|NOT_FOUND|404/i.test(
		error instanceof Error ? error.message : String(error),
	);
}

/** The tenant's theme repository, created empty when it does not exist yet. */
export async function openThemeArtifactRepo(
	artifacts: ArtifactsBinding,
	orgSlug: string,
): Promise<{ repo: ArtifactsRepo; created: boolean }> {
	const name = themeArtifactRepoName(orgSlug);
	try {
		return { repo: await artifacts.get(name), created: false };
	} catch (error) {
		if (!isArtifactsNotFound(error)) throw error;
	}
	await artifacts.create(name, {
		description: `CMS theme source for ${orgSlug}`,
		readOnly: false,
		setDefaultBranch: "main",
	});
	return { repo: await artifacts.get(name), created: true };
}
