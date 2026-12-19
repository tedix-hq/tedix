import {
	type JsonValue,
	JsonValueSchema,
} from "@tedix/api-contract/schemas/common";

export function parseJsonRecord(raw: unknown): Record<string, JsonValue> {
	if (!raw) return {};
	const parsed = JsonValueSchema.safeParse(
		typeof raw === "string" ? JSON.parse(raw) : raw,
	);
	return parsed.success &&
		parsed.data !== null &&
		typeof parsed.data === "object" &&
		!Array.isArray(parsed.data)
		? parsed.data
		: {};
}
