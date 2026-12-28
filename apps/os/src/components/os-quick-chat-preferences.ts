/**
 * An opaque per-organization, per-person key under which the widget remembers
 * the last chosen tedi or Home. Hashed so no email lands in browser storage.
 */
import { sha256Hex } from "@tedix/worker-kit/crypto";

export async function quickChatPreferenceKey(
	organizationId: string,
	person: string,
): Promise<string | undefined> {
	if (!person) return undefined;
	try {
		return (await sha256Hex(`${organizationId}\n${person}`)).slice(0, 32);
	} catch {
		return undefined;
	}
}
