import { listMachineOwners } from "@tedix/db/queries/machines/reports";
import { getMemberByCanonicalUserId } from "@tedix/db/queries/member-reads";
import type { BaseContext } from "../rpc/orpc";

type Deps = Pick<BaseContext, "db">;

/**
 * The active human member whose runners report this machine, or undefined
 * when no one account reports it.
 */
export async function machineOwner(deps: Deps, orgId: string, machine: string) {
	const owner = (await listMachineOwners(deps.db, { orgId })).get(
		machine.toLowerCase(),
	);
	if (!owner?.startsWith("user:")) return undefined;
	const member = await getMemberByCanonicalUserId(
		deps.db,
		orgId,
		owner.slice(5),
	);
	if (
		member?.status === "active" &&
		member.kind === "human" &&
		member.userId &&
		member.descopeUserId
	)
		return { id: member.userId, subject: member.descopeUserId };
}
