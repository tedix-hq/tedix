const words = (text: string) => text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * The name a person carries until they set their own: the part of their address
 * before the @, written as a name. The address itself stays private. A +tag
 * follows in brackets, because it is what tells two such accounts apart.
 */
export function nameFromEmail(email: string | null | undefined): string | null {
	const at = email?.lastIndexOf("@") ?? -1;
	// `identity.invalid` stands in for a person whose address is not known.
	if (!email || at < 1 || email.endsWith("@identity.invalid")) return null;
	const [local = "", ...tag] = email.slice(0, at).toLowerCase().split("+");
	const name = words(local)
		.map((word) => word[0]!.toUpperCase() + word.slice(1))
		.join(" ");
	const account = words(tag.join(" ")).join(" ");
	return name && account ? `${name} (${account})` : name || null;
}
