import { readKernelRequestPolicy } from "../kernel/request-policy";
import { repositoryTargetGithubToken } from "../kernel/request-target-readers";
import type { BaseContext } from "../rpc/orpc";

/**
 * Use a registered GitHub credential. A verified Ship receipt can also use
 * the credential for its configured product and Ship repository pair.
 */
export async function githubCompareHeaders(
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
