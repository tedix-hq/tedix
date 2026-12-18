/**
 * An opaque per-organization, per-person key under which the widget remembers
 * the last chosen tedi or Home. Hashed so no email lands in browser storage.
 */
export async function quickChatPreferenceKey(
	organizationId: string,
	person: string,
): Promise<string | undefined> {
	if (!person) return undefined;
	try {
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(`${organizationId}\n${person}`),
		);
		return [...new Uint8Array(digest).slice(0, 16)]
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
	} catch {
		return undefined;
	}
}
