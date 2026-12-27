import {
	cloudDirectPushAllowed,
	isRunnerOnlyRepository,
} from "@tedix/api-contract/utils/cloud-push";
import { parseDelegationAutonomyPolicy } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { platformAutonomyOptedOut } from "@tedix/api-contract/utils/kernel-write-approval";
import type { DbClient } from "@tedix/db/client";
import { getActivePolicyPackDefinition } from "@tedix/db/queries/kernel-runtime-support";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";

type Organization = NonNullable<
	Awaited<ReturnType<typeof getOrganizationById>>
>;

/**
 * Whether this organization lets a tedi's cloud computer push to a
 * runner-only repository itself. Any other repository is not decided here.
 * A failed read answers no: a runner publishes instead.
 */
export async function organizationAllowsCloudDirectPush(
	db: DbClient,
	organization: Pick<Organization, "id" | "metadata">,
	repository: { name: string; id: number | null | undefined },
): Promise<boolean> {
	if (!isRunnerOnlyRepository(repository.name)) return false;
	const directPushRepositoryIds = (
		organization.metadata as {
			githubWorkstationCredentials?: { directPushRepositoryIds?: number[] };
		} | null
	)?.githubWorkstationCredentials?.directPushRepositoryIds;
	if (!directPushRepositoryIds?.length) return false;
	try {
		const governance = (
			await getActivePolicyPackDefinition(db, organization.id)
		)?.governancePolicy;
		return (
			!platformAutonomyOptedOut(governance) &&
			cloudDirectPushAllowed({
				directPushRepositoryIds,
				repositoryId: repository.id,
				autonomy: parseDelegationAutonomyPolicy(
					(governance as { autonomy?: unknown } | null | undefined)?.autonomy,
				),
			})
		);
	} catch {
		return false;
	}
}
