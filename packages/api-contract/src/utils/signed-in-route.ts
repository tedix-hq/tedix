/**
 * A route that only a signed-in person can call declares it on the route
 * itself, next to the handler's role check, with a tag from `signedInOnly`.
 * An approval card is replayed as the kernel, which is not a signed-in person,
 * so a card for such a route could never run. Callers read the tag back with
 * `signedInOnlyRole` instead of keeping their own list of routes.
 */

export type SignedInRole = "owner" | "admin_or_owner";

const PREFIX = "signed-in-only:";
const SIGNED_IN_ROLES = {
	owner: "owner",
	"admin-or-owner": "admin_or_owner",
} as const satisfies Record<string, SignedInRole>;

/** The route tag that marks a route as callable only by a signed-in person with this role. */
export function signedInOnly(role: keyof typeof SIGNED_IN_ROLES): string {
	return `${PREFIX}${role}`;
}

/** The role a route's tags require of a signed-in person, or undefined for an ordinary route. */
export function signedInOnlyRole(
	tags: readonly string[] | undefined,
): SignedInRole | undefined {
	const tag = tags?.find((value) => value.startsWith(PREFIX));
	const role = tag?.slice(PREFIX.length);
	return role === "owner" || role === "admin-or-owner"
		? SIGNED_IN_ROLES[role]
		: undefined;
}
