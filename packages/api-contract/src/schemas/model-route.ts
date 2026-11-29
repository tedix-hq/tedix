import * as z from "zod";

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

const OWNED_HOSTS = [
	"tedix.dev",
	"workers.dev",
	"tedix.ai",
	"tedix.net",
] as const;

const FORBIDDEN_HOSTNAMES = new Set([
	"localhost",
	"ip6-localhost",
	"broadcasthost",
]);

function isIPv4Literal(hostname: string): boolean {
	const parts = hostname.split(".");
	return (
		parts.length === 4 &&
		parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
	);
}

function isIPv6Literal(hostname: string): boolean {
	return hostname.startsWith("[") || hostname.includes(":");
}

/** Numeric hostnames like `2130706433` or `0177.0.0.1` are IP literals too. */
function isObscuredIpLiteral(hostname: string): boolean {
	if (/^\d+$/.test(hostname)) return true;
	const parts = hostname.split(".");
	return (
		parts.length >= 1 &&
		parts.length <= 4 &&
		parts.every((part) => /^(0x[0-9a-f]+|\d+)$/i.test(part))
	);
}

/**
 * The call-time egress rule for an organization route: the URL parser
 * canonicalizes the host first, so `0x7f.0.0.1`, `2130706433` and punycode
 * forms are judged on the resolved name. HTTPS only; no IP literals, no
 * localhost-style names, none of our own public hosts. DNS-private ranges are
 * refused where they can be checked (IP literals); named hosts behind private
 * DNS are the organization's own declared endpoint and the org's key only ever
 * goes to this exact URL.
 */
export function modelRouteTargetBlockReason(rawUrl: string): string | null {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		return "not a valid URL";
	}
	if (url.protocol !== "https:") return "must use https";
	const hostname = url.hostname.toLowerCase();
	if (!hostname) return "has no host";
	if (
		isIPv4Literal(hostname) ||
		isIPv6Literal(hostname) ||
		isObscuredIpLiteral(hostname)
	)
		return "IP literal hosts are not allowed";
	if (FORBIDDEN_HOSTNAMES.has(hostname)) return "localhost is not allowed";
	if (
		hostname.endsWith(".localhost") ||
		hostname.endsWith(".local") ||
		hostname.endsWith(".internal") ||
		hostname.endsWith(".lan") ||
		hostname.endsWith(".corp") ||
		hostname.endsWith(".home")
	)
		return "local-style hostnames are not allowed";
	if (
		OWNED_HOSTS.some(
			(host) => hostname === host || hostname.endsWith(`.${host}`),
		)
	)
		return "Tedix platform hosts cannot be model routes";
	if (url.username || url.password)
		return "credentials in the route URL are not allowed";
	return null;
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
