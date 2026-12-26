import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { JsonValueSchema } from "../schemas/common";
import {
	SelectedConnectionCredentialSchema,
	StoredApiKeySchema,
	StoredCredentialFieldsSchema,
} from "../schemas/connection-credentials";
import {
	PoppyConnectionTokenInputSchema,
	PoppyConnectionTokenOutputSchema,
} from "../schemas/poppy-connection-token";
import {
	ResolveToolGatewaySecretInputSchema,
	ResolveToolGatewaySecretResponseSchema,
} from "../schemas/mcp-governance";

export const connectionTokensProcedures = {
	/**
	 * Fetch a connection token on behalf of a tedi
	 * POST /connections/tedi-token
	 *
	 * Auth: tk_ access key or service token
	 * Uses scope-aware token retrieval from Descope Token Vault.
	 */
	fetchTediToken: oc
		.route({
			method: "POST",
			path: "/tedi-token",

			summary: "Fetch provider token for tedi",
			description:
				"Retrieve an OAuth access token for a connected provider on behalf of a tedi. Supports tenant, user, or hybrid credential resolution from Descope Token Vault.",
			mcp: { hidden: true, retired: true, scope: "mcp:settings.write" },
		})
		.input(
			z.object({
				/** Tedi ID requesting the token */
				tediId: z.uuid(),
				delegatedToolUse: z
					.object({ appId: z.uuid(), arguments: JsonValueSchema })
					.strict()
					.optional(),
				connectionInstanceId: z.uuid().optional(),
				/** Descope outbound app ID for the provider */
				providerId: z.string().min(1),
				/** Optional scopes to request */
				scopes: z.array(z.string()).optional(),
				/** Token scope: "tenant" (org-shared, default), "user" (caller/owner personal credential), or "hybrid" (user first, then tenant). */
				scope: z.enum(["tenant", "user", "hybrid"]).default("tenant"),
				/** Hybrid lookup order. Defaults to user-first. */
				preference: z.enum(["user-first", "tenant-first"]).optional(),
				/** Calling user's Descope userId — enables per-user credential resolution */
				userId: z.string().optional(),
			}),
		)
		.output(
			z.object({
				/** OAuth access token */
				accessToken: z.string(),
				/** Token expiration timestamp (unix seconds), if available */
				expiresAt: z.number().optional(),
				/** OAuth scopes granted */
				scopes: z.array(z.string()).optional(),
				selectedCredential: SelectedConnectionCredentialSchema.optional(),
			}),
		),

	fetchPoppyToken: oc
		.route({
			method: "POST",
			path: "/poppy-token",

			summary: "Resolve an explicitly allowed Poppy app connection",
			mcp: { audience: "platform" },
		})
		.input(PoppyConnectionTokenInputSchema)
		.output(PoppyConnectionTokenOutputSchema),

	/**
	 * Fetch a connection token at the org/tenant level — no tedi proxy required.
	 * POST /connections/org-token
	 *
	 * Use when the caller is a human user (or any non-tedi context). This is
	 * the abridged version of fetchTediToken without the owner-personal hop,
	 * so it works even for orgs that haven't created a tedi yet.
	 *
	 * Auth: any standard auth path. Caller's organizationId must match the
	 * input organizationId (or platform-admin override).
	 */
	fetchOrgToken: oc
		.route({
			method: "POST",
			path: "/org-token",

			summary: "Fetch provider token for org/tenant",
			description:
				"Scope-aware credential lookup that doesn't require a tedi. Defaults to tenant-scoped credentials and supports user or hybrid lookup when requested.",
			mcp: { hidden: true, retired: true, scope: "mcp:settings.write" },
		})
		.input(
			z.object({
				/**
				 * Target organization. Accepts either D1 UUID or Descope tenant id
				 * shape (`org_<slug>`, `personal_<id>`, `T<id>`) — the MCP edge
				 * passes JWT tenant claims verbatim and they're Descope-shaped for
				 * human OAuth users. Server translates either form to the canonical
				 * D1 UUID before resolution.
				 */
				organizationId: z.string().min(1),
				delegatedToolUse: z
					.object({ appId: z.uuid(), arguments: JsonValueSchema })
					.strict()
					.optional(),
				connectionInstanceId: z.uuid().optional(),
				requireExactAccount: z.literal(true).optional(),
				includeAccountRevision: z.literal(true).optional(),
				/** Descope outbound app ID for the provider */
				providerId: z.string().min(1),
				/** Optional scopes to request */
				scopes: z.array(z.string()).optional(),
				/** Token scope: "tenant" (org-shared, default), "user" (caller personal credential), or "hybrid" (user first, then tenant). */
				scope: z.enum(["tenant", "user", "hybrid"]).default("tenant"),
				/** Hybrid lookup order. Defaults to user-first. */
				preference: z.enum(["user-first", "tenant-first"]).optional(),
				/** Calling user's Descope userId — enables per-user credential resolution */
				userId: z.string().optional(),
				/**
				 * Optional connection label (e.g. per-project routing hint from
				 * X-Tedix-Connection-Label). When set, the label-scoped credential
				 * (project-specific outbound app such as `promptwatch-{label}`) is
				 * preferred; resolution falls back to the default provider
				 * credential when no labeled credential exists.
				 */
				label: z.string().min(1).max(64).optional(),
			}),
		)
		.output(
			z.object({
				accessToken: z.string(),
				expiresAt: z.number().optional(),
				scopes: z.array(z.string()).optional(),
				selectedCredential: SelectedConnectionCredentialSchema.optional(),
			}),
		),

	/**
	 * Release the organization secret a pinned tool-gateway revision names.
	 * POST /connections/tool-gateway-secret
	 *
	 * The MCP edge resolves the org's `tool-gateway` policy pack through
	 * mcpGovernance/resolveToolGateway, pins its revisionId, then asks for
	 * the credential of exactly that revision — the policy is re-read here
	 * so the reference can never name a secret outside the pinned policy.
	 *
	 * Auth: platform principal, or trusted service binding carrying a
	 * verified MCP tool actor and `connections.read`/`connections.execute`
	 * scope. The forwarded organization must match the target.
	 */
	resolveToolGatewaySecret: oc
		.route({
			method: "POST",
			path: "/tool-gateway-secret",

			summary: "Release the pinned tool gateway credential",
			description:
				"Decrypts the organization secret that the named `tool-gateway` policy revision references. The revision must be an organization-scoped pack owned by the target organization.",
			mcp: { audience: "platform" },
		})
		.input(ResolveToolGatewaySecretInputSchema)
		.output(ResolveToolGatewaySecretResponseSchema),

	/**
	 * Fetch a fresh access token for a connected provider
	 * POST /connections/fetch-token
	 *
	 * Calls Descope's outboundApplication.fetchToken() to retrieve a current
	 * OAuth access token for the specified provider. Descope handles refresh
	 * token rotation automatically.
	 */
	fetchToken: oc
		.route({
			method: "POST",
			path: "/fetch-token",

			summary: "Fetch provider access token",
			description:
				"Retrieve a fresh OAuth access token for a connected provider. Descope handles token refresh automatically.",
			mcp: { hidden: true, retired: true, audience: "platform" },
		})
		.input(
			z.object({
				/** Descope outbound app ID for the provider */
				providerId: z.string().min(1),
				/** Optional scopes to request (uses provider defaults if omitted) */
				scopes: z.array(z.string()).optional(),
			}),
		)
		.output(
			z.object({
				/** OAuth access token */
				accessToken: z.string(),
				/** Token expiration timestamp (unix seconds), if available */
				expiresAt: z.number().optional(),
				/** OAuth scopes granted */
				scopes: z.array(z.string()).optional(),
			}),
		),

	/**
	 * Store an API key for a connection provider
	 * POST /connections/store-api-key
	 *
	 * Stores credentials in Descope AIH Token Vault. Use project-specific
	 * outbound app IDs for multiple credentials of the same upstream service.
	 */
	storeApiKey: oc
		.route({
			method: "POST",
			path: "/store-api-key",
			summary: "Store API key for provider",
			description:
				"Store an API key credential for a connection provider that uses key-based authentication instead of OAuth. Credentials are uploaded to Descope AIH Token Vault.",
			mcp: { hidden: true, retired: true },
		})
		.input(
			z
				.object({
					/** Descope outbound app ID for the provider */
					providerId: z.string().min(1),
					/** Opaque API key value to store when the provider has a single field. */
					apiKey: StoredApiKeySchema.optional(),
					/**
					 * Provider-specific field values. The API composes these into the
					 * exact opaque value stored in Descope Token Vault using the
					 * provider credential profile.
					 */
					credentialFields: StoredCredentialFieldsSchema.optional(),
					/** Credential scope: "tenant" (org-shared, default) or "user" (personal) */
					tokenScope: z.enum(["tenant", "user"]).default("tenant").optional(),
				})
				.refine(
					(input) =>
						!!input.apiKey?.trim() ||
						Object.values(input.credentialFields ?? {}).some((value) =>
							value.trim(),
						),
					{
						message: "Either apiKey or credentialFields is required",
						path: ["apiKey"],
					},
				),
		)
		.output(
			z.object({
				success: z.literal(true),
				message: z.string(),
			}),
		),

	/**
	 * Store an API key for a tedi-scoped connection provider
	 * POST /connections/tedi/{tediId}/store-api-key
	 */
	storeTediApiKey: oc
		.route({
			method: "POST",
			path: "/tedi/{tediId}/store-api-key",
			summary: "Store API key for tedi provider",
			description:
				"Store a tenant-scoped API key credential for a tedi connection provider in Descope AIH Token Vault. Provider-specific credentialFields are composed with the same opaque-token template as the org/user path.",
			mcp: { hidden: true, retired: true, scope: "mcp:settings.write" },
		})
		.input(
			z
				.object({
					tediId: z.uuid(),
					/** Descope outbound app ID for the provider */
					providerId: z.string().min(1),
					/** Opaque API key value to store when the provider has a single field. */
					apiKey: StoredApiKeySchema.optional(),
					/**
					 * Provider-specific field values. The API composes these into the
					 * exact opaque value stored in Descope Token Vault using the
					 * provider credential profile.
					 */
					credentialFields: StoredCredentialFieldsSchema.optional(),
				})
				.refine(
					(input) =>
						!!input.apiKey?.trim() ||
						Object.values(input.credentialFields ?? {}).some((value) =>
							value.trim(),
						),
					{
						message: "Either apiKey or credentialFields is required",
						path: ["apiKey"],
					},
				),
		)
		.output(
			z.object({
				success: z.literal(true),
				message: z.string(),
			}),
		),
};
