import {
	SelectedConnectionCredentialSchema,
	type SelectedConnectionCredential,
} from "@tedix/api-contract/schemas/connection-credentials";
import type { SkillConsentCredential } from "./approval-skill-consent";
import { isRecord } from "@tedix/api-contract/utils/is-record";

export type ExpectedPolicyCredential =
	| SelectedConnectionCredential
	| SkillConsentCredential;

export function hasSkillConsentCredential(
	credential: unknown,
): credential is SkillConsentCredential {
	return (
		isRecord(credential) &&
		typeof credential.revalidateSkillConsent === "function"
	);
}

/** Compare a service-resolved selection and an independently verified account revision. */
export function matchesTenantPolicyCredential(
	expected: unknown,
	actual: unknown,
	expectedAccountRevision: string,
): boolean {
	const skillConsent = hasSkillConsentCredential(expected);
	const selection = skillConsent
		? {
				organizationId: expected.organizationId,
				providerId: expected.providerId,
				scope: expected.scope,
				connectionInstanceId: expected.connectionInstanceId,
				accountRevisionDigest: expected.accountRevisionDigest,
			}
		: expected;
	const reviewed = SelectedConnectionCredentialSchema.safeParse(selection);
	const selected = SelectedConnectionCredentialSchema.safeParse(actual);
	if (!reviewed.success || !selected.success) return false;
	if (
		!/^[a-f0-9]{64}$/.test(expectedAccountRevision) ||
		expectedAccountRevision !== selected.data.accountRevisionDigest
	)
		return false;
	const left = reviewed.data;
	const right = selected.data;
	// Only the skill-consent path requests a revision digest for a default connection.
	if (!(left.connectionInstanceId && right.connectionInstanceId)) {
		if (!skillConsent || left.scope !== "tenant" || right.scope !== "tenant")
			return false;
	}
	return (
		left.organizationId === right.organizationId &&
		left.providerId === right.providerId &&
		left.scope === right.scope &&
		left.connectionInstanceId === right.connectionInstanceId &&
		(left.scope !== "user" ||
			(right.scope === "user" && left.userId === right.userId))
	);
}
