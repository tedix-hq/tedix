import { sha256Hex } from "@tedix/worker-kit/crypto";

/**
 * Who someone is to the others in a shared file: the same for one person
 * everywhere in an organization, without telling their account.
 */
export async function personKey(
	tenantId: string,
	kind: string,
	id: string,
): Promise<string> {
	return opaqueKey(`${tenantId}:${kind}:${id}`);
}

export async function opaqueKey(input: string): Promise<string> {
	return `p_${(await sha256Hex(input)).slice(0, 32)}`;
}
