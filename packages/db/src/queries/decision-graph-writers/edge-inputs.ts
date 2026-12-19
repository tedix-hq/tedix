import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";

export const jsonRecord = (
	value: JsonValue | undefined | null,
): Record<string, JsonValue> =>
	value && typeof value === "object" && !Array.isArray(value) ? value : {};
export const metadataIds = (value: JsonValue | undefined): string[] =>
	(typeof value === "string" ? [value] : Array.isArray(value) ? value : [])
		.filter((id): id is string => typeof id === "string" && !!id.trim())
		.slice(0, 50);
export const edgeNote = (text: string) =>
	containsCardSecret([text])
		? "Recorded decision"
		: text.replace(/\s+/g, " ").trim().slice(0, 280);
