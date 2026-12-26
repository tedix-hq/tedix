import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { PoppyPostSchema } from "@tedix/api-contract/schemas/personal-agent-conversation";

export type Owner = {
	organizationId: string;
	clientId: string;
	userId: string;
	version: string;
};
export type PostedMessage = NonNullable<
	ReturnType<typeof PoppyPostSchema.parse>["message"]
>;

export const ownerKey = (owner: Owner) =>
	JSON.stringify([owner.organizationId, owner.clientId, owner.userId]);

export function canonical(value: JsonValue): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${canonical(value[k]!)}`)
			.join(",")}}`;
	return JSON.stringify(value);
}

export function mapPostedMessage(requestId: string, raw: PostedMessage) {
	const human = raw.author.type === "human";
	const message: Record<string, JsonValue> = {
		id: requestId,
		role: "user",
		author: { type: human ? "human" : "agent" },
	};
	for (const key of ["text", "data", "context"] as const)
		if (raw[key] !== undefined) message[key] = raw[key]!;
	// Only company messages carry the extensions offered here, so a visitor's are dropped.
	if (!human && raw.as_of_cursor) message.as_of_cursor = raw.as_of_cursor;
	return message;
}
