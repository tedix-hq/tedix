import { TenantToolPolicyBoundDescriptorSchema } from "@tedix/api-contract/schemas/tenant-tool-policy";
import type { z } from "zod";

type TenantToolPolicyBoundDescriptor = z.infer<
	typeof TenantToolPolicyBoundDescriptorSchema
>;

/** The app action a reviewed descriptor covers, with or without a reviewed subject. */
export function descriptorMount(
	descriptor: TenantToolPolicyBoundDescriptor | null,
) {
	return descriptor && "kind" in descriptor ? descriptor.mount : descriptor;
}

/** The subject a rule revision must keep when it is edited or regranted. */
export function editedRuleSubject(
	descriptor: TenantToolPolicyBoundDescriptor | null,
): string {
	if (!descriptor || !("kind" in descriptor)) return JSON.stringify(["legacy"]);
	return descriptor.kind === "profile"
		? JSON.stringify([descriptor.kind, descriptor.actorUserId])
		: JSON.stringify([descriptor.kind, descriptor.subject]);
}

/** Matches the server's subject key for deleted-rule fences. */
export function reviewedSubjectIdentity(value: unknown): string | null {
	const parsed = TenantToolPolicyBoundDescriptorSchema.safeParse(value);
	if (!parsed.success || !("kind" in parsed.data)) return null;
	const descriptor = parsed.data;
	if (descriptor.kind === "profile")
		return JSON.stringify(["user", descriptor.actorUserId]);
	const subject = descriptor.subject;
	return subject.scope === "principal"
		? JSON.stringify([
				"machine-principal",
				subject.principalId,
				subject.mcpServerId,
			])
		: JSON.stringify([
				"machine-session",
				subject.principalId,
				subject.mcpServerId,
				subject.sessionId,
				subject.clientRecordId,
			]);
}
