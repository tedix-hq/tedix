import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { createMcpLogger } from "../log";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import { resolveTediSlug, schemaAccepts } from "./handler-context-params";
import { enforceRpcToolContextParams } from "./handler-rpc-params";
import { readToolConfigExtension } from "./tool-config-extensions";

const log = createMcpLogger("mcp.tool_handler");

export async function resolveRpcToolTedi(
	params: Record<string, unknown>,
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	endpoint: string,
	transport: string,
): Promise<{ verifiedCredentialTediActor: string | null } | RpcToolResult> {
	const aggregateConfig = {
		_aggregateTediId: readToolConfigExtension(config, "_aggregateTediId"),
		_aggregateTediOrgId: readToolConfigExtension(config, "_aggregateTediOrgId"),
		_aggregateTediSlug: readToolConfigExtension(config, "_aggregateTediSlug"),
		_credentialDerivedTediActor: readToolConfigExtension(
			config,
			"_credentialDerivedTediActor",
		),
		_voiceSubject: readToolConfigExtension(config, "_voiceSubject"),
		tediBooleanParams: readToolConfigExtension(config, "tediBooleanParams"),
	};
	const omitAggregateTediId =
		config.staticParams?.__tedixOmitAggregateTediId === true;
	delete params.__tedixOmitAggregateTediId;
	const credentialDerivedTediActor =
		aggregateConfig._credentialDerivedTediActor === true;
	const selectedAggregateTediId =
		typeof aggregateConfig._aggregateTediId === "string"
			? aggregateConfig._aggregateTediId
			: null;
	// The opt-out sentinel rides inside staticParams because that field survives
	// catalog normalization and durable aggregate caches. It is consumed above
	// and never reaches the API contract. Voice synthesis is the one explicit
	// transform that consumes tediId locally and replaces it with a typed subject.
	const includeAggregateTediIdParam =
		!omitAggregateTediId || aggregateConfig._voiceSubject === "aggregateTedi";
	let verifiedCredentialTediActor: string | null = null;
	if (credentialDerivedTediActor) {
		// An aggregate namespace is a routing/read projection, never an identity
		// credential. Lifecycle writes may act as a tedi only when authentication
		// already established that exact actor. `service` covers the explicit,
		// trusted delegation hop: its caller identity is populated only after the
		// service-binding auth rewrite. Human OAuth, external-agent credentials,
		// anonymous callers, and a different tedi all fail closed here.
		const caller = ctx.callerIdentity;
		const credentialCanActAsTedi =
			(caller?.authType === "tedi" || caller?.authType === "service") &&
			typeof caller.tediId === "string" &&
			caller.tediId.length > 0;
		const aggregateOrgId =
			typeof aggregateConfig._aggregateTediOrgId === "string"
				? aggregateConfig._aggregateTediOrgId
				: null;
		const organizationMatches =
			!aggregateOrgId ||
			!caller?.organizationId ||
			caller.organizationId === aggregateOrgId;

		if (
			!credentialCanActAsTedi ||
			!selectedAggregateTediId ||
			caller.tediId !== selectedAggregateTediId ||
			!organizationMatches
		) {
			return {
				data: {
					error:
						"This mutation requires a verified credential for the selected tedi",
				},
				status: 403,
			};
		}
		verifiedCredentialTediActor = caller.tediId;
	}
	if (credentialDerivedTediActor) delete params.tediId;
	if (
		!credentialDerivedTediActor &&
		includeAggregateTediIdParam &&
		config.allowExplicitTediId === false &&
		typeof aggregateConfig._aggregateTediId === "string"
	) {
		// A tedi-prefixed curated surface is an ownership boundary, not a
		// caller-selectable default. Establish it before derived tedi transforms,
		// then reassert it after the generic caller-context guard below.
		params.tediId = aggregateConfig._aggregateTediId;
	}
	if (
		!credentialDerivedTediActor &&
		includeAggregateTediIdParam &&
		!params.tediId &&
		typeof aggregateConfig._aggregateTediId === "string" &&
		config.allowExplicitTediId
	) {
		params.tediId = aggregateConfig._aggregateTediId;
	}

	const hasTrustedAggregateTediBinding =
		includeAggregateTediIdParam &&
		typeof aggregateConfig._aggregateTediId === "string" &&
		aggregateConfig._aggregateTediId.length > 0 &&
		(config.allowExplicitTediId === true ||
			// Curated owner-bound tools hide tediId from caller input while
			// supplying it in server-generated config. That public schema must
			// not erase the required owner or an optional ownership filter.
			(config.allowExplicitTediId === false &&
				config.staticParams?.tediId === aggregateConfig._aggregateTediId));
	let tediIdFromTrustedAggregate = hasTrustedAggregateTediBinding;
	if (
		!credentialDerivedTediActor &&
		!params.tediId &&
		typeof aggregateConfig._aggregateTediSlug === "string" &&
		config.allowExplicitTediId
	) {
		const resolved = await resolveTediSlug(
			ctx,
			aggregateConfig._aggregateTediSlug,
		);
		if (resolved) {
			params.tediId = resolved;
			tediIdFromTrustedAggregate = true;
		}
	}

	// Resolve slug → tediId before security enforcement. When the caller
	// passes a slug instead of a UUID tediId, look up the tedi record via the
	// API so that enforceContextParams sees a real tediId. Only runs for tools
	// that opt into cross-tedi operations (allowExplicitTediId).
	if (params.slug && !params.tediId && config.allowExplicitTediId) {
		const resolved = await resolveTediSlug(ctx, String(params.slug));
		if (resolved) {
			params.tediId = resolved;
			delete params.slug;
		}
	}

	const tediBooleanParams = aggregateConfig.tediBooleanParams;
	if (
		params.tediId &&
		tediBooleanParams &&
		typeof tediBooleanParams === "object" &&
		!Array.isArray(tediBooleanParams)
	) {
		for (const [inputKey, targetKey] of Object.entries(
			tediBooleanParams as Record<string, string>,
		)) {
			if (input[inputKey] === true) {
				params[targetKey] = params.tediId;
			}
			delete params[inputKey];
		}
	}

	const contextError = enforceRpcToolContextParams(
		params,
		ctx,
		config,
		endpoint,
		transport,
	);
	if (contextError) return contextError;

	if (
		!credentialDerivedTediActor &&
		includeAggregateTediIdParam &&
		config.allowExplicitTediId === false &&
		typeof aggregateConfig._aggregateTediId === "string"
	) {
		// `_aggregateTediId` is minted by aggregateAndPrefixTools(), not accepted
		// from tool input. It therefore represents the selected aggregate tool's
		// trusted owner and must win over both caller input and caller identity.
		params.tediId = aggregateConfig._aggregateTediId;
	}

	if (
		!credentialDerivedTediActor &&
		!ctx.callerIdentity?.tediId &&
		!params.tediId
	) {
		// Use the app's configured tedi when request-level resolution left it unset.
		// External agents have their own identity, and people acting as themselves
		// can also call apps without a tedi.
		const caller = ctx.callerIdentity;
		const missingTediExpected = Boolean(
			caller?.authType === "external_agent" ||
			(caller?.userId &&
				!caller.skillRunId &&
				(caller.authType === "oauth" || caller.authType === "user")),
		);
		if (ctx.appMetadata) {
			const mcpConfig = ctx.appMetadata.mcpConfig as
				| Record<string, unknown>
				| undefined;
			const policyTediId = (
				mcpConfig?.tediPolicy as Record<string, unknown> | undefined
			)?.tediId;
			if (typeof policyTediId === "string" && policyTediId) {
				console.log(
					`[handler] Resolved tediId from tediPolicy: ${policyTediId} for endpoint: ${endpoint}`,
				);
				params.tediId = policyTediId;
			} else if (!missingTediExpected) {
				log.warn("Tedi identity missing from policy", {
					event: "handler.tedi_identity_missing_policy",
					appId: ctx.appId,
					toolName: ctx.toolId,
					outcome: "misconfigured",
				});
			}
		} else if (!missingTediExpected) {
			log.warn("Tedi identity missing from app metadata", {
				event: "handler.tedi_identity_missing_metadata",
				appId: ctx.appId,
				toolName: ctx.toolId,
				outcome: "misconfigured",
			});
		}
	}

	if (readToolConfigExtension(config, "_voiceSubject") === "aggregateTedi") {
		if (typeof params.tediId !== "string" || params.tediId.length === 0) {
			return {
				data: {
					error: "Unable to resolve tedi subject for spoken-reply synthesis",
				},
				status: 400,
			};
		}
		params.subject = { type: "tedi", tediId: params.tediId };
		delete params.tediId;
	}
	if (credentialDerivedTediActor) delete params.tediId;
	// Final chokepoint for every tediId injection above (ownership reassert,
	// aggregate defaults, tediPolicy fallback): a strict oRPC contract that
	// does not declare tediId rejects the whole call on the unknown key, and a
	// procedure that cannot read the field gains no defence-in-depth from it.
	// Enforcement has already run with the injected value; org-scoped
	// home-mirror tools on tedi-prefixed surfaces (cto.create_work_item and
	// siblings) were 100% unreachable without this.
	// Work comments derive their author from the verified caller in the RPC
	// headers, even when an aggregate tool supplies a tediId in static params.
	if (
		omitAggregateTediId ||
		(transport === "rpc" && endpoint === "workItems/addComment") ||
		(!tediIdFromTrustedAggregate &&
			!schemaAccepts(ctx.toolInputSchema, "tediId", endpoint))
	) {
		delete params.tediId;
	}

	return { verifiedCredentialTediActor };
}
