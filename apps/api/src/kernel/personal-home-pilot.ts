import type {
	PersonalHomeRows,
	PersonalHomeRuntime,
} from "@tedix/db/queries/durable-sqlite/personal-home-rpc";
import { organizationStoreRuntime } from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import { findPersonalHomeOwner } from "@tedix/db/queries/kernel-home-pilot";
import type { BaseContext } from "../rpc/orpc";

/** Pass the canonical bounded page through its personal owner where the workspace runtime is installed. */
export async function readPersonalHomePage<Kind extends keyof PersonalHomeRows>(
	context: Pick<BaseContext, "env" | "db">,
	scope: { organizationId: string; conversationId: string },
	kind: Kind,
	key: string,
	rows: PersonalHomeRows[Kind],
): Promise<PersonalHomeRows[Kind]> {
	const runtime = organizationStoreRuntime<PersonalHomeRuntime>(
		context.env as unknown as object,
		scope.organizationId,
	);
	if (!runtime) return rows;
	const owner = await findPersonalHomeOwner(context.db, scope);
	if (!owner) return rows;
	return runtime.refreshPersonalHomePage(owner, kind, key, rows);
}
