import type { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { type BaseContext, createContext } from "./context";

type Member = NonNullable<Awaited<ReturnType<typeof getMemberByUserId>>>;

/**
 * A context for something Tedix does for a person outside their own request,
 * with exactly the access their membership gives them now. Null when they are
 * no longer an active person of the organization.
 */
export function personContext(
	env: CloudflareEnv,
	db: BaseContext["db"],
	organizationId: string,
	member: Member | null | undefined,
	url: string,
	waitUntil?: BaseContext["waitUntil"],
): (BaseContext & { userId: string }) | null {
	if (
		member?.status !== "active" ||
		member.kind !== "human" ||
		!member.userId ||
		!member.descopeUserId
	)
		return null;
	return {
		...createContext(new Request(url), env, waitUntil, db),
		organizationId,
		authType: "user",
		user: { sub: member.descopeUserId } as NonNullable<BaseContext["user"]>,
		userId: member.userId,
		userRole: member.role,
		userPermissionOverrides: member.customPermissions ?? [],
		organizationMembership: { ...member, subject: member.descopeUserId },
	};
}
