import * as z from "zod";
import { capabilityTargetBlockReason } from "./capability-target";
import { CredentialRefSchema } from "./model-route";

/**
 * Organization tool gateway (control-plane capability "tool-gateway").
 *
 * An organization inherits the published platform gateway — the shared
 * multi-tenant upstream proxy — or publishes a versioned organization
 * override as a policy pack with slug `tool-gateway`, pointing tool calls at
 * its own MCP Streamable HTTP endpoint. Every publish is a recorded revision;
 * a call pins the revision it resolved, so a later override never changes a
 * recorded call's gateway. A broken override stops the call — never a silent
 * platform fallback.
 *
 * The policy carries a credential REFERENCE (an organization secret name),
 * never the key.
 */
export const TOOL_GATEWAY_CAPABILITY = "tool-gateway" as const;
export const TOOL_GATEWAY_POLICY_SLUG = "tool-gateway" as const;
/** Key under `policy_packs.definition` holding the parsed policy. */
export const TOOL_GATEWAY_DEFINITION_KEY = "toolGateway" as const;

/** How the edge authenticates to the organization's gateway. */
export const ToolGatewayAuthSchema = z.strictObject({
	kind: z.literal("bearer"),
	header: z.enum(["authorization", "api-key"]).default("authorization"),
	credentialRef: CredentialRefSchema,
});
export type ToolGatewayAuth = z.infer<typeof ToolGatewayAuthSchema>;

export const ToolGatewayPolicySchema = z.strictObject({
	version: z.literal(1),
	/** MCP Streamable HTTP endpoint, e.g. `https://gw.example.com/mcp`. */
	endpoint: z.string().min(8).max(2000),
	auth: ToolGatewayAuthSchema,
});
export type ToolGatewayPolicy = z.infer<typeof ToolGatewayPolicySchema>;

export function parseToolGatewayPolicy(
	value: unknown,
): ToolGatewayPolicy | null {
	const parsed = ToolGatewayPolicySchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

/**
 * The call-time egress rule for an organization gateway. Shared with the
 * other tenant-target capabilities in `capability-target.ts` so this one
 * never loosens them; checked again on every call, not only at save time.
 */
export function toolGatewayTargetBlockReason(rawUrl: string): string | null {
	return capabilityTargetBlockReason(rawUrl, "tool gateways");
}
