import { orpcErrorCode } from "@/lib/orpc-error";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/**
 * Reads the Needs you sources as the signed-in person may see them.
 *
 * A source the server refuses with FORBIDDEN holds nothing this person can
 * act on, so it counts as empty instead of as a failed read. Its cached rows
 * go too: they may predate a role change. Owners and admins may read every
 * source, so a refusal there stays an error, as does every other failure.
 * While the role is still loading a refusal waits, so a viewer never sees the
 * error flash by.
 */
export function useOmitRefused() {
	const context = useOsOperationalContext();
	const role = context.data?.authority.role;
	const limited = role
		? role !== "owner" && role !== "admin"
		: context.isPending;
	return <T extends { error: unknown }>(query: T): T =>
		limited && orpcErrorCode(query.error) === "FORBIDDEN"
			? {
					...query,
					data: undefined,
					error: null,
					failureReason: null,
					hasNextPage: false,
					isError: false,
				}
			: query;
}
