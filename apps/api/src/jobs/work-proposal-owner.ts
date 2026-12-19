import type { DbClient } from "@tedix/db/client";
import { getMembersByOrganization } from "@tedix/db/queries/member-memberships";
import { getMemberByCanonicalUserId } from "@tedix/db/queries/member-reads";

type OwnerReference = {
	orgId: string;
	ownerType: string | null;
	ownerId: string | null;
};

export async function lookupHumanOwner(
	db: DbClient,
	orgId: string,
	userId: string | null,
) {
	if (userId !== null) {
		const member = await getMemberByCanonicalUserId(db, orgId, userId);
		return member?.status === "active" && member.kind === "human"
			? member.userId
			: null;
	}
	const owners = await getMembersByOrganization(db, orgId, {
		role: "owner",
		status: "active",
	});
	return (
		owners.find((member) => member.kind === "human" && member.userId)?.userId ??
		null
	);
}

export async function humanOwner(
	db: DbClient,
	item: OwnerReference,
	projectOwnerId: string | null,
	resolveOwner = lookupHumanOwner,
) {
	for (const id of new Set([
		item.ownerType === "user" ? item.ownerId : null,
		projectOwnerId,
	])) {
		if (!id) continue;
		const ownerId = await resolveOwner(db, item.orgId, id);
		if (ownerId !== null) return ownerId;
	}
	return resolveOwner(db, item.orgId, null);
}
