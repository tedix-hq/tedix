import { getRequestOrganizationMembership } from "../org-membership";
import { type BaseContext, createReasonedError, ErrorCodes } from "../orpc";

/**
 * `purpose` names the operation in refusals: "Work mutation" by default; a
 * read passes its own name so a denied read is not reported as a write.
 */
export async function verifiedActiveUserMembership(
	context: BaseContext,
	orgId: string,
	requirement = "active",
	purpose = "Work mutation",
) {
	const subject =
		context.authType === "user" && typeof context.user?.sub === "string"
			? context.user.sub.trim()
			: "";
	if (!subject)
		throw createReasonedError(
			ErrorCodes.FORBIDDEN,
			"user_principal_required",
			`${purpose} requires an authenticated ${requirement} user principal`,
		);
	const membership = await getRequestOrganizationMembership(
		context,
		orgId,
		subject,
		{ canonicalUserId: context.userId },
	);
	if (
		membership?.status !== "active" ||
		membership.kind !== "human" ||
		!membership.userId
	)
		throw createReasonedError(
			ErrorCodes.FORBIDDEN,
			"membership_inactive",
			`${purpose} requires a canonical active organization user identity`,
		);
	return membership as typeof membership & { userId: string };
}
