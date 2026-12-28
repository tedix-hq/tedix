import { halfCharacterPath } from "@tedix/api-contract/utils/half-character-path";
import { ORPCError } from "@orpc/server";

/** Refuse before normalizing or writing any part of a person's edit. */
export function requireSavableText(value: unknown): void {
	const path = halfCharacterPath(value);
	if (path)
		throw new ORPCError("BAD_REQUEST", {
			message: `Nothing was changed: ${path} holds half of a character, usually an emoji cut in two (an unpaired UTF-16 surrogate), which cannot be saved. Send whole characters and make the call again.`,
		});
}
