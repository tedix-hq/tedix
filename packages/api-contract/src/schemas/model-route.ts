import * as z from "zod";
import { capabilityTargetBlockReason } from "./capability-target";

/**
 * Organization model routes (control-plane capability "model-route").
 *
 * An organization inherits the published platform model routes or publishes a
 * versioned organization override as a policy pack with slug
 * `model-routes`. Every publish is a recorded revision; a run pins the
 * revision it resolved, so a later override never changes a run's route.
 *
 * A route speaks the OpenAI-compatible Chat Completions contract — the
 * interface LiteLLM, OpenRouter, Cloudflare and most tenant gateways already
 * expose. The policy carries a credential REFERENCE (an organization secret
 * name), never the key.
 */
export const MODEL_ROUTE_CAPABILITY = "model-route" as const;
export const MODEL_ROUTE_POLICY_SLUG = "model-routes" as const;
/** Key under `policy_packs.definition` holding the parsed policy. */
export const MODEL_ROUTE_DEFINITION_KEY = "modelRoutes" as const;

const identifier = z
	.string()
	.min(1)
	.max(200)
	.regex(/^[^/?#\s]+$/, "identifiers cannot contain /, ?, # or whitespace");

/** Mirrors `credential_ref` in the residency/Azure-secrets contract. */
export const CredentialRefSchema = z
	.string()
	.regex(
		/^[A-Za-z][A-Za-z0-9_]{0,99}$/,
		"A credential reference is an organization secret name",
	);
export type CredentialRef = z.infer<typeof CredentialRefSchema>;

export const TenantModelRouteSchema = z.strictObject({
	id: identifier,
	api: z.literal("openai-chat"),
	/** Origin plus optional path prefix, e.g. `https://gw.example.com/v1`. */
	baseUrl: z.string().min(8).max(2000),
	auth: z.strictObject({
		kind: z.literal("bearer"),
		header: z.enum(["authorization", "api-key"]).default("authorization"),
		credentialRef: CredentialRefSchema,
	}),
	/** Requested model ref -> upstream model id on this gateway. */
	models: z.record(z.string().min(1).max(300), z.string().min(1).max(300)),
});
export type TenantModelRoute = z.infer<typeof TenantModelRouteSchema>;

/** One ordered fallback hop after the default route. */
export const ModelRouteBackupHopSchema = z.strictObject({
	routeId: identifier,
});
export type ModelRouteBackupHop = z.infer<typeof ModelRouteBackupHopSchema>;

export const ModelRoutePolicySchema = z
	.strictObject({
		version: z.literal(1),
		routes: z.array(TenantModelRouteSchema).min(1).max(8),
		/** Route used when the caller asks for a mapped model ref. */
		defaultRouteId: identifier,
		/** Ordered same-organization hops tried when the default route fails. */
		backup: z.array(ModelRouteBackupHopSchema).max(4).default([]),
		/**
		 * Opt-in: when every tenant hop fails, the request may fall back to the
		 * platform model route, which bills credits. Without this a broken
		 * override stops the call — never a silent platform fallback.
		 */
		platformFallback: z.boolean().default(false),
	})
	.superRefine((policy, ctx) => {
		const ids = new Set<string>();
		for (const route of policy.routes) {
			if (ids.has(route.id))
				ctx.addIssue({
					code: "custom",
					path: ["routes"],
					message: `Duplicate route id ${route.id}`,
				});
			ids.add(route.id);
		}
		if (!ids.has(policy.defaultRouteId))
			ctx.addIssue({
				code: "custom",
				path: ["defaultRouteId"],
				message: "Default route must be one of routes[].id",
			});
		for (const [index, hop] of policy.backup.entries()) {
			if (!ids.has(hop.routeId))
				ctx.addIssue({
					code: "custom",
					path: ["backup", index, "routeId"],
					message: "Backup hop must reference one of routes[].id",
				});
		}
	});
export type ModelRoutePolicy = z.infer<typeof ModelRoutePolicySchema>;

export function parseModelRoutePolicy(value: unknown): ModelRoutePolicy | null {
	const parsed = ModelRoutePolicySchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

// =============================================================================
// CALL-TIME TARGET SAFETY
// =============================================================================

/**
 * The call-time egress rule for an organization route. Shared with the other
 * tenant-target capabilities in `capability-target.ts` so a new capability
 * never loosens them.
 */
export function modelRouteTargetBlockReason(rawUrl: string): string | null {
	return capabilityTargetBlockReason(rawUrl, "model routes");
}

/** Ordered tenant hops for one requested model ref: default, then backups. */
export function tenantModelRouteHops(
	policy: ModelRoutePolicy,
	modelRef: string,
): Array<{ route: TenantModelRoute; upstreamModelId: string }> {
	const byId = new Map(policy.routes.map((route) => [route.id, route]));
	const ordered = [
		policy.defaultRouteId,
		...policy.backup.map((hop) => hop.routeId),
	];
	const hops: Array<{ route: TenantModelRoute; upstreamModelId: string }> = [];
	for (const id of ordered) {
		const route = byId.get(id);
		const upstreamModelId = route?.models[modelRef];
		if (route && upstreamModelId) hops.push({ route, upstreamModelId });
	}
	return hops;
}
