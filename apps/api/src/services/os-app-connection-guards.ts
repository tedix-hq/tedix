import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";

/** Keeps the app's refusal text while allowing the agent to offer the right connect link. */
export class WorkspaceConnectionNotConnected extends Error {
	constructor(
		message: string,
		readonly expiredAccountId?: string,
	) {
		super(message);
	}
}

/**
 * Anyone with build access to the workspace decides a call through a shared
 * account; a call through a personal account is decided only by its own person.
 * Callers check active organization membership; access is read live here.
 */
export async function mayDecideWorkspaceConnection(
	db: BaseContext["db"],
	target: Record<string, unknown>,
	requesterId: string | undefined,
	approverId: string,
): Promise<boolean> {
	return (
		typeof target.workspaceId === "string" &&
		(target.connectionScope === "tenant" || approverId === requesterId) &&
		["build", "owner"].includes(
			(await readWorkspaceSessionRole(db, target.workspaceId, approverId)) ??
				"",
		)
	);
}

/**
 * A write that was sent to the gateway and not confirmed. It is not a refusal:
 * the provider may have applied it.
 */
export class WorkspaceConnectionWriteUnconfirmed extends Error {
	constructor() {
		super(
			"The connected account change was not confirmed and may have happened. Check the account before trying again; do not retry automatically.",
		);
	}
}

export function refuseConnectionCall(): never {
	throw createError(
		ErrorCodes.FORBIDDEN,
		"Connection call is not permitted for this slot",
	);
}

/**
 * Binds one reviewed argument path to the slot's provider resource. `*` walks
 * each array item; any other step must be an own property of a plain object.
 */
export function checkResourceBindingPath(
	value: unknown,
	path: string[],
	providerResourceId: string,
): void {
	if (!path.length) {
		if (value !== providerResourceId) refuseConnectionCall();
		return;
	}
	const [head, ...tail] = path;
	if (head === "*") {
		if (!Array.isArray(value) || !value.length || value.length > 50)
			refuseConnectionCall();
		for (const item of value)
			checkResourceBindingPath(item, tail, providerResourceId);
		return;
	}
	if (
		!head ||
		["__proto__", "constructor", "prototype"].includes(head) ||
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		!Object.hasOwn(value, head)
	)
		refuseConnectionCall();
	checkResourceBindingPath(
		(value as Record<string, unknown>)[head],
		tail,
		providerResourceId,
	);
}
