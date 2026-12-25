import type {
	PersonalHomeRows,
	PersonalHomeRuntime,
} from "@tedix/db/queries/durable-sqlite/personal-home-rpc";
import { usesOrganizationStore } from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import { findPersonalHomeOwner } from "@tedix/db/queries/kernel-home-pilot";
import type { BaseContext } from "../rpc/orpc";

/** Pass the canonical bounded page through its personal owner when selected. */
export async function readPersonalHomePage<Kind extends keyof PersonalHomeRows>(
	context: Pick<BaseContext, "env" | "db">,
	scope: { organizationId: string; conversationId: string },
	kind: Kind,
	key: string,
	rows: PersonalHomeRows[Kind],
): Promise<PersonalHomeRows[Kind]> {
	const bindings = context.env as unknown as {
		WORKSPACE_RUNTIME?: PersonalHomeRuntime;
	};
	if (!usesOrganizationStore(bindings, scope.organizationId)) return rows;
	const owner = await findPersonalHomeOwner(context.db, scope);
	if (!owner) return rows;
	if (!bindings.WORKSPACE_RUNTIME)
		throw new Error("Personal Home runtime is unavailable");
	return bindings.WORKSPACE_RUNTIME.refreshPersonalHomePage(
		owner,
		kind,
		key,
		rows,
	);
}
