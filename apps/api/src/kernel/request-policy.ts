import { KernelRequestPolicySchema } from "@tedix/api-contract/schemas/kernel-request";
import { getActivePolicyPackDefinition } from "@tedix/db/queries/kernel-runtime-support";
import type { BaseContext } from "../rpc/orpc";

export async function readKernelRequestPolicy(
	context: Pick<BaseContext, "db">,
	organizationId: string,
) {
	const definition = await getActivePolicyPackDefinition(
		context.db,
		organizationId,
	);
	if (definition?.kernelRequestCoordinator === undefined) return null;
	const policy = KernelRequestPolicySchema.parse(
		definition.kernelRequestCoordinator,
	);
	return policy.enabled ? policy : null;
}
