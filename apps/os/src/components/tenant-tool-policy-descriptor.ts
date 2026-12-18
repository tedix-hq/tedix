import type { TenantToolPolicyBoundDescriptorSchema } from "@tedix/api-contract/schemas/tenant-tool-policy";
import type { z } from "zod";

type TenantToolPolicyBoundDescriptor = z.infer<
	typeof TenantToolPolicyBoundDescriptorSchema
>;

/** The subject a rule revision must keep when it is edited or regranted. */
export function editedRuleSubject(
	descriptor: TenantToolPolicyBoundDescriptor,
): string {
	return descriptor.kind === "profile"
		? JSON.stringify([descriptor.kind, descriptor.actorUserId])
		: JSON.stringify([descriptor.kind, descriptor.subject]);
}
