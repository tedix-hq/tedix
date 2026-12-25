import { identityValue } from "./facet-turn-context";
import { readIdentityHints } from "./parent-turn-identity-normalization";

/**
 * A runtime object belongs to the first tedi and organization saved in it.
 * A request for any other owner is refused; the saved owner never changes.
 */
interface Owner {
	tediId?: string | null;
	orgId?: string | null;
}

class StoredOwnerMismatchError extends Error {
	constructor() {
		super("This runtime object belongs to another tedi");
		this.name = "StoredOwnerMismatchError";
	}
}

function belongsToAnother(stored: Owner, requested: Owner): boolean {
	const differs = (
		saved: string | null | undefined,
		asked: string | null | undefined,
	) => {
		const a = identityValue(saved);
		const b = identityValue(asked);
		return a !== undefined && b !== undefined && a !== b;
	};
	const other =
		differs(stored.tediId, requested.tediId) ||
		differs(stored.orgId, requested.orgId);
	if (other)
		console.error({
			component: "tedi-runtime",
			event: "tedi.runtime.owner_mismatch",
			storedTediId: stored.tediId,
			requestedTediId: requested.tediId,
			storedOrganizationId: stored.orgId,
			requestedOrganizationId: requested.orgId,
		});
	return other;
}

export function assertStoredOwner(stored: Owner, requested: Owner): void {
	if (belongsToAnother(stored, requested)) throw new StoredOwnerMismatchError();
}

/** Runs before the SDK, which sends saved state as soon as a socket opens. */
export function refuseOtherOwner(
	stored: Owner,
	request: Request,
): Response | null {
	return belongsToAnother(stored, readIdentityHints(request.headers))
		? Response.json(
				{ error: "Conflict", message: "Runtime owner mismatch" },
				{ status: 409 },
			)
		: null;
}
