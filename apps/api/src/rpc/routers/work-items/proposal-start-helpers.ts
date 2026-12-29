import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import type { BaseContext } from "../../orpc";

type Tedi = { id: string; name: string };

/** A UUID derived from a seed, so a retried start reuses its Home run. */
export async function seededUuid(seed: string): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)),
	);
	digest[6] = (digest[6]! & 0x0f) | 0x80;
	digest[8] = (digest[8]! & 0x3f) | 0x80;
	const hex = [...digest.slice(0, 16)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Work acceptance accepts only the assigned ID or, for generic Tedi, the
 * default available to the person. An inbox proposal can offer a name or slug
 * as a hint and fall back to the default.
 */
export async function proposalTedi(
	context: BaseContext,
	orgId: string,
	wanted: string | undefined,
	acceptingUserId?: string,
): Promise<Tedi | null> {
	const { defaultFactoryOwner } =
		await import("../../../services/factory-owner");
	const candidates = (await getTedisByOrganization(context.db, orgId))
		.filter(
			(tedi) =>
				!acceptingUserId ||
				(tedi.status === "active" &&
					(tedi.scope !== "personal" || tedi.ownerUserId === acceptingUserId)),
		)
		.map((tedi) => ({
			id: tedi.id,
			slug: tedi.slug,
			name: tedi.name,
			displayName: tedi.displayName,
			createdAt: tedi.createdAt,
			operator:
				tedi.mcpCapabilityProfile === "org_admin" ||
				tedi.mcpCapabilityProfile === "platform_admin",
		}));
	if (acceptingUserId && wanted) {
		const assigned = candidates.find((tedi) => tedi.id === wanted);
		return assigned
			? { id: assigned.id, name: assigned.displayName || assigned.name }
			: null;
	}
	const key = wanted?.trim().toLowerCase();
	const named = key
		? candidates.find(
				(t) =>
					t.id.toLowerCase() === key ||
					t.slug.toLowerCase() === key ||
					t.name.toLowerCase() === key ||
					(t.displayName ?? "").toLowerCase() === key,
			)
		: undefined;
	const pick = named ?? defaultFactoryOwner(candidates);
	return pick ? { id: pick.id, name: pick.displayName || pick.name } : null;
}

export function proposalStartReceiptId(workItemId: string): string {
	return `${workItemId}:proposal-started`;
}

export function osLink(context: BaseContext, path: string): string {
	const base = (context.env as { OS_URL?: string }).OS_URL;
	return base && /^https?:\/\//.test(base)
		? `${base.replace(/\/+$/, "")}${path}`
		: path;
}
