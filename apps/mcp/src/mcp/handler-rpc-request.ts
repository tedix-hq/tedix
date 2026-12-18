import { outboundTraceMeta } from "@tedix/mcp-shared/trace-context";
import { OWNER_HOST_SESSION_HEADER } from "@tedix/api-contract/contracts/external-agent-identity";
import { ListAgentSessionRequestsInputSchema } from "@tedix/api-contract/schemas/agent-session-requests";
import { OrgIdParamSchema } from "@tedix/api-contract/schemas/common";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { delegatedMachineScopes } from "@tedix/mcp-shared/auth/scopes";
import { z } from "zod";
import { createMcpLogger } from "../log";
import type { RpcToolResult, ToolExecutionContext } from "./handler";
import { resolveRpcOrganizationId } from "./handler-caller-scope";
import {
	enforceContextParams,
	resolveTediSlug,
	schemaAccepts,
} from "./handler-context-params";
import {
	homeApprovedToolScopes,
	isPublicRpcToolExecution,
} from "./handler-egress";
import { applyMcpCustomHeaders } from "./handler-external-request";
import {
	TEDIX_KERNEL_RUN_META_KEY,
	TEDIX_WORK_ITEM_META_KEY,
	TEDIX_TRACE_BUNDLE_META_KEY,
	metaString,
} from "./handler-request-context";
import { attachExchangedToken } from "./token-exchange-pilot";
import { readToolConfigExtension } from "./tool-config-extensions";
import { applyWorkflowExecutionHeaders } from "./workflow-execution-headers";

const log = createMcpLogger("mcp.tool_handler");
const workItemIdSchema = z.uuid();

interface RpcToolRequest {
	params: Record<string, unknown>;
	headers: Record<string, string>;
	orgId: ReturnType<typeof resolveRpcOrganizationId>;
}

export async function buildRpcToolRequest(
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	endpoint: string,
	transport: string,
): Promise<RpcToolRequest | RpcToolResult> {
	// Build request params from input via paramMap + staticParams
	// paramMap direction: { inputFieldName: apiFieldName }
	const params: Record<string, unknown> = { ...config.staticParams };
	if (config.paramMap) {
		for (const [inputKey, targetKey] of Object.entries(config.paramMap)) {
			const value = input[inputKey];
			// Skip undefined and empty arrays — AI hosts often send [] for optional array params
			if (value === undefined) continue;
			if (Array.isArray(value) && value.length === 0) continue;
			params[targetKey] = value;
		}
	} else {
		// No paramMap — pass all input through
		Object.assign(params, input);
	}

	// Code Mode inner calls can reach the transport without SDK input validation.
	if (
		transport === "rpc" &&
		endpoint === "workItems/listEvents" &&
		!workItemIdSchema.safeParse(params.id).success
	) {
		return {
			status: 400,
			data: {
				code: "BAD_REQUEST",
				error:
					"Pass the full Work Item UUID in the id field to list its events.",
				retryable: false,
			},
		};
	}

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

	// Security: Force-set appId and tediId from the authenticated context
	// for internal transports (rest/rpc) to prevent cross-app/cross-tedi
	// data access. The API layer enforces org-scoped access as the primary
	// guard — this is defense-in-depth.
	//
	// Config-driven: tools opt into cross-entity operations by setting
	// `allowExplicitAppId` or `allowExplicitTediId` in their D1 config.
	// No hardcoded endpoint lists — tedis self-configure without code deploys.
	enforceContextParams(params, ctx, config, endpoint, ctx.toolInputSchema);
	if (transport === "rpc" && endpoint === "members/listMembers") {
		// Code Mode knows the selected organization even when the caller omits
		// the input. This also covers platform callers, whom opt-in injection
		// skips so their explicit targets can pass through.
		const organizationId = OrgIdParamSchema.shape.organizationId;
		if (params.organizationId === undefined) {
			params.organizationId =
				organizationId.safeParse(ctx.callerIdentity?.organizationId).data ??
				ctx.app?.organizationId;
		}
		if (!organizationId.safeParse(params.organizationId).success) {
			return {
				status: 400,
				data: {
					code: "BAD_REQUEST",
					error: "Select an organization or pass its UUID in organizationId.",
					retryable: false,
				},
			};
		}
	}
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
	if (
		omitAggregateTediId ||
		(!tediIdFromTrustedAggregate &&
			!schemaAccepts(ctx.toolInputSchema, "tediId", endpoint))
	) {
		delete params.tediId;
	}

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};

	headers["X-Service-Binding"] = "true";
	const lineageHeaders = [
		[TEDIX_KERNEL_RUN_META_KEY, "X-Tedix-Kernel-Run-Id"],
		[TEDIX_WORK_ITEM_META_KEY, "X-Tedix-Work-Item-Id"],
		[TEDIX_TRACE_BUNDLE_META_KEY, "X-Tedix-Trace-Bundle-Id"],
	] as const;
	for (const [metaKey, headerName] of lineageHeaders) {
		const value = metaString(ctx.requestMeta, metaKey);
		if (value) headers[headerName] = value.slice(0, 512);
	}
	Object.assign(headers, outboundTraceMeta(ctx.traceId));
	if (ctx.executionId) {
		headers["X-Tedix-Mcp-Execution-Id"] = ctx.executionId;
	}
	headers["X-Tedix-Mcp-Tool-Id"] = ctx.toolId;
	const forwardCallerUser =
		!isPublicRpcToolExecution(ctx, config) &&
		ctx.bearerToken &&
		(ctx.callerIdentity?.authType === "oauth" ||
			ctx.callerIdentity?.authType === "user");
	// Tools may opt into forwarding the authenticated caller's user ID (a
	// claim, not the JWT) on the service-binding call — e.g. Home direct reads
	// act under the user's speaker authority (docs/engineering/product/tedix-os.md). This keeps the
	// service-binding auth/permissions (no forwarded-user RBAC path) and only
	// adds the id so the kernel can resolve the user's own provider connection.
	// A Home/kernel call (trusted service binding, bound to the user's
	// primary tedi) always names the human it acts for, so apps/api can let
	// that member reach their own private Workspace and nobody else's.
	const kernelActingUser =
		ctx.callerIdentity?.authType === "service" &&
		ctx.callerIdentity.kernel === true;
	const forwardActingUser =
		(readToolConfigExtension(config, "_forwardCallerAuth") === true ||
			kernelActingUser) &&
		Boolean(ctx.callerIdentity?.userId);
	if (forwardCallerUser) {
		headers["X-Forwarded-Authorization"] = `Bearer ${ctx.bearerToken}`;
		headers["X-Tedix-Caller-Type"] = "mcp-edge-user";
		// The edge just validated these capability scopes. Carry them over the
		// trusted binding so apps/api can evaluate platform authority for a
		// human operator without confusing that person with a tedi identity.
		const callerScopes = ctx.callerIdentity?.scopes ?? [];
		if (callerScopes.length > 0) {
			headers["X-Tedix-Mcp-Caller-Scopes"] = callerScopes.join(" ");
		}
		// Owner-host Agent-Session verified for this Code Mode execution.
		// apps/api re-validates it against the forwarded user on every call.
		if (ctx.callerIdentity?.ownerHostSessionId) {
			headers[OWNER_HOST_SESSION_HEADER] =
				ctx.callerIdentity.ownerHostSessionId;
		}
	}
	if (forwardActingUser && ctx.callerIdentity?.userId) {
		headers["X-Tedix-Acting-User"] = ctx.callerIdentity.userId;
	}
	// Only a Home creation carries this provenance to the creator ledger.
	// The API rechecks active tenant membership; service scopes still apply.
	if (
		kernelActingUser &&
		ctx.callerIdentity?.userId &&
		endpoint === "workItems/create"
	)
		headers["X-Tedix-Kernel"] = "true";
	if (
		ctx.callerIdentity?.tediId &&
		(ctx.callerIdentity.authType === "tedi" ||
			ctx.callerIdentity.authType === "service")
	) {
		headers["X-Tedix-Tedi-Id"] = ctx.callerIdentity.tediId;
		// Carry the tedi's capability scopes across the MCP→API hop. A tedi's
		// Descope roles are not in its JWT, so apps/api cannot re-derive its
		// authority from the token; the edge already resolved these scopes from
		// D1 `tedis.mcp_capability_profile` (resolveTediScopes), which is the
		// platform's source of truth. Without this, a `platform_admin` tedi
		// arrives at apps/api as a bare service binding with no principal and is
		// rejected by every `isPlatformPrincipal()` gate. Spoofing is not a
		// concern: these headers only exist on the trusted Worker-to-Worker
		// binding (public ingress strips the marker — see
		// `isServiceBinding`), and the tedi never supplies them itself.
		const tediScopes = ctx.callerIdentity.scopes ?? [];
		if (tediScopes.length > 0) {
			headers["X-Tedix-Tedi-Scopes"] = tediScopes.join(" ");
		}
	}
	if (
		!headers["X-Tedix-Tedi-Scopes"] &&
		(ctx.callerIdentity?.scopes?.length ?? 0) > 0
	) {
		// Fallback delegation for callers with no other authority path at
		// apps/api: tedis get source "mcp-tool" trust and interactive users
		// get X-Forwarded-Authorization, but a machine credential (AIH M2M
		// clients present as authType "oauth" with credentialMode "aih-m2m";
		// plain m2m likewise) arrived as a bare service binding and
		// forbidden-failed every machine-fenced guard. Delegate the
		// machine-vocabulary translation of the edge-validated granular MCP
		// capability scopes (mcp:tedis.read → tedis:read); platform:admin
		// deliberately does not expand into machine authority. For callers
		// that do authenticate at the API (forwarded user auth), that plane
		// wins and this header is inert.
		// Forward the originals plus the translation: some API guards demand
		// mcp:-vocabulary machine scopes (mcp:memory.read), which the original
		// grants satisfy by exact scope matching.
		const callerScopes = ctx.callerIdentity?.scopes ?? [];
		const machineScopes = delegatedMachineScopes(callerScopes);
		if (machineScopes.length > 0) {
			headers["X-Tedix-Tedi-Scopes"] = [
				...new Set([...callerScopes, ...machineScopes]),
			].join(" ");
		}
	}
	if (
		ctx.callerIdentity?.authType === "external_agent" &&
		ctx.callerIdentity.externalAgentPrincipalId &&
		ctx.callerIdentity.externalAgentSessionId &&
		ctx.callerIdentity.externalAgentClientRecordId
	) {
		headers["X-Tedix-Caller-Type"] = "mcp-edge-external-agent";
		headers["X-Tedix-External-Agent-Principal-Id"] =
			ctx.callerIdentity.externalAgentPrincipalId;
		headers["X-Tedix-External-Agent-Session-Id"] =
			ctx.callerIdentity.externalAgentSessionId;
		headers["X-Tedix-External-Agent-Client-Record-Id"] =
			ctx.callerIdentity.externalAgentClientRecordId;
		if (
			ctx.callerIdentity.clientId &&
			ctx.callerIdentity.externalAgentMcpServerId
		) {
			headers["X-Tedix-External-Agent-OAuth-Client-Id"] =
				ctx.callerIdentity.clientId;
			headers["X-Tedix-External-Agent-Mcp-Server-Id"] =
				ctx.callerIdentity.externalAgentMcpServerId;
		}
	}
	if (credentialDerivedTediActor && verifiedCredentialTediActor) {
		// Authentication established this actor before aggregate routing. The
		// selected namespace was checked only for equality and cannot mint it.
		headers["X-Tedix-Tedi-Id"] = verifiedCredentialTediActor;
	}
	if (
		endpoint === "workInteractions/respond" &&
		ctx.callerIdentity?.authType === "service" &&
		ctx.callerIdentity.kernel &&
		ctx.callerIdentity.approvedWorkResponderUserId
	) {
		headers["X-Tedix-Approved-Work-Responder"] =
			ctx.callerIdentity.approvedWorkResponderUserId;
	}
	if (
		ctx.callerIdentity?.authType === "service" &&
		ctx.callerIdentity.kernel &&
		ctx.callerIdentity.approvedFactoryRequestId
	)
		headers["X-Tedix-Approved-Factory-Request"] =
			ctx.callerIdentity.approvedFactoryRequestId;
	// Operator provenance for skill-run admission.
	// When a human OAuth caller invokes an RPC tool through the gateway,
	// apps/api sees only the service binding — the person vanishes. Forward
	// the end-user id on the trusted hop so admission paths (run_skill_workflow)
	// can record who started the run. Same spoofing argument as the tedi
	// headers above: this header only exists Worker-to-Worker.
	if (ctx.callerIdentity?.authType === "oauth" && ctx.callerIdentity.userId) {
		headers["X-Tedix-End-User-Id"] = ctx.callerIdentity.userId;
	}
	// Pass org context for scoped API calls. Platform operators may explicitly
	// address another tenant; all other callers stay pinned to their served app.
	const orgId = resolveRpcOrganizationId(
		ctx.callerIdentity,
		ctx.app?.organizationId,
		params,
	);
	if (orgId) {
		headers["X-Tedix-Org-Id"] = orgId;
	}
	if (ctx.app?.id) {
		headers["X-Tedix-Mcp-App-Id"] = ctx.app.id;
	}
	if (ctx.app?.slug) {
		headers["X-Tedix-Mcp-App-Slug"] = ctx.app.slug;
	}
	if (ctx.app?.organizationId) {
		headers["X-Tedix-Mcp-App-Org-Id"] = ctx.app.organizationId;
	}
	// Forward skill workflow run identity so the API layer can default
	// `source` URIs on memory writes (skill://runs/{runId}) and cascade
	// cleanup on revoke. Skill-runner sets these on inbound requests;
	// they ride along the entire skill-runtime → mcp → api chain.
	if (ctx.callerIdentity?.skillRunId) {
		headers["X-Tedix-Skill-Run-Id"] = ctx.callerIdentity.skillRunId;
	}
	if (ctx.callerIdentity?.skillId) {
		headers["X-Tedix-Skill-Id"] = ctx.callerIdentity.skillId;
	}
	// The Home run a delegated tedi works for, from its token: a tool can
	// default to answering in that run's conversation.
	if (ctx.callerIdentity?.tediId && ctx.callerIdentity.requestRootRunId) {
		headers["X-Tedix-Home-Run-Id"] = ctx.callerIdentity.requestRootRunId;
	}
	// Tedix-private x-mcp-header: config-declared custom headers (rpc/rest).
	applyMcpCustomHeaders(headers, config, params);
	applyWorkflowExecutionHeaders(headers, ctx.callerIdentity, {
		includeTedixProvenance: true,
	});
	// Token exchange pilot (off unless TOKEN_EXCHANGE_PILOT is "on"): a
	// tedi's RPC call carries a one-call token narrowed to this tool.
	if (transport === "rpc")
		await attachExchangedToken({
			env: ctx.env,
			endpoint,
			toolId: ctx.toolId,
			config: config as unknown as Record<string, unknown>,
			mcpConfig: ctx.appMetadata?.mcpConfig as
				| Record<string, unknown>
				| undefined,
			readOnlyHint: ctx.readOnlyHint,
			callerOrganizationId: ctx.callerIdentity?.organizationId,
			headers,
			serviceBinding: true,
			signal: ctx.signal,
		});
	// An approved Home write: governance verified the receipt for exactly
	// this tool and these arguments. Delegate only the scopes this tool
	// requires, for this one request; apps/api still runs its guard and
	// tenant and member checks. An exchanged token keeps narrowing instead.
	if (
		ctx.callerIdentity?.authType === "service" &&
		ctx.callerIdentity.kernel === true &&
		ctx.callerIdentity.homeApprovedCall === true
	) {
		if (ctx.callerIdentity.approvedHomeAgentPrincipalId) {
			headers["X-Tedix-Kernel"] = "true";
			headers["X-Tedix-Actor-Type"] = "external_agent";
			headers["X-Tedix-Actor-Id"] =
				ctx.callerIdentity.approvedHomeAgentPrincipalId;
		}
		if (ctx.callerIdentity.approvedToolUserId) {
			headers["X-Tedix-Approved-Tool-User"] =
				ctx.callerIdentity.approvedToolUserId;
		}
		const approvedScopes = homeApprovedToolScopes(
			ctx.toolId,
			config,
			transport,
			ctx.appMetadata?.mcpConfig as Record<string, unknown> | undefined,
			params,
			ctx.readOnlyHint,
		);
		if (ctx.callerIdentity.approvedToolUserId && transport === "rpc")
			headers["X-Tedix-Tedi-Scopes"] = approvedScopes.join(" ");
		else if (approvedScopes.length > 0)
			headers["X-Tedix-Tedi-Scopes"] = [
				...new Set([
					...(headers["X-Tedix-Tedi-Scopes"]?.split(/\s+/).filter(Boolean) ??
						[]),
					...approvedScopes,
				]),
			].join(" ");
	}

	if (transport === "rpc" && endpoint === "workAgentSessions/listRequests") {
		// The API reads caller context from headers and rejects undeclared body
		// fields. Use its contract even when the tool schema is missing or stale.
		for (const key of Object.keys(params)) {
			if (!Object.hasOwn(ListAgentSessionRequestsInputSchema.shape, key)) {
				delete params[key];
			}
		}
	}

	return { params, headers, orgId };
}
