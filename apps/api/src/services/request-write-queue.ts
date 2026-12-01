import {
	GatewayChangeRecordInputSchema,
	type GatewayChangeRecordInput,
} from "@tedix/api-contract/schemas/audit";
import * as z from "zod";

type QueueBindings = Pick<CloudflareEnv, "AUTOMATION_EVENTS">;

const organizationIdSchema = z.string().min(1).max(128);
const apiKeyIdentitySchema = z.object({
	id: z.string().min(1).max(128),
	organizationId: organizationIdSchema,
});
export const ApiKeyUsageMessageSchema = z.strictObject({
	kind: z.literal("api_key_usage"),
	key: apiKeyIdentitySchema,
	id: z.uuid(),
	observedAt: z.iso.datetime({ precision: 3 }),
	ipAddress: z.string().max(64).optional(),
	userAgent: z.string().max(512).optional(),
});

export async function enqueueApiKeyUsage(
	env: QueueBindings,
	key: z.input<typeof apiKeyIdentitySchema>,
	metadata?: { ipAddress?: string; userAgent?: string },
): Promise<void> {
	const event = ApiKeyUsageMessageSchema.parse({
		kind: "api_key_usage",
		key,
		id: crypto.randomUUID(),
		observedAt: new Date().toISOString(),
		ipAddress: metadata?.ipAddress?.slice(0, 64),
		userAgent: metadata?.userAgent?.slice(0, 512),
	});
	if (!env.AUTOMATION_EVENTS) throw new Error("Automation queue unavailable");
	await env.AUTOMATION_EVENTS.send(event, { contentType: "json" });
}

export const GatewayChangeRecordMessageSchema = z.strictObject({
	kind: z.literal("gateway_change_record"),
	organizationId: organizationIdSchema,
	record: GatewayChangeRecordInputSchema.required({
		id: true,
		recordedAt: true,
	}),
});

export async function enqueueGatewayChangeRecord(
	env: QueueBindings,
	organizationId: string,
	input: GatewayChangeRecordInput,
) {
	const message = GatewayChangeRecordMessageSchema.parse({
		kind: "gateway_change_record",
		organizationId,
		record: {
			...input,
			id: input.id ?? crypto.randomUUID(),
			recordedAt: input.recordedAt ?? new Date().toISOString(),
		},
	});
	// Allow room for queue framing below Cloudflare's 128 KB message limit.
	if (new TextEncoder().encode(JSON.stringify(message)).byteLength > 120_000)
		throw new Error("Gateway change record exceeds the queue message limit");
	if (!env.AUTOMATION_EVENTS) throw new Error("Automation queue unavailable");
	await env.AUTOMATION_EVENTS.send(message, { contentType: "json" });
	return { ...message.record, sequence: 0 };
}
