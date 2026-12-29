/**
 * The name a person carries until they set their own: the part of their address
 * before the @, written as a name. The address itself stays private.
 */
export function nameFromEmail(email: string | null | undefined): string | null {
	const at = email?.lastIndexOf("@") ?? -1;
	// `identity.invalid` stands in for a person whose address is not known.
	if (!email || at < 1 || email.endsWith("@identity.invalid")) return null;
	const words = email
		.slice(0, at)
		.replace(/\+.*$/, "")
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean)
		.map((word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase());
	return words.join(" ") || null;
}
