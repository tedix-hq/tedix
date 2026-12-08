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
