import { sha256Hex } from "@tedix/worker-kit/crypto";
import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	MCP_RESULT_TYPE_INPUT_REQUIRED,
	readInputRequiredResult,
} from "@tedix/mcp-shared/protocol";
import { stripMemberOnlyInjectFields } from "@tedix/mcp-shared/auth/caller-trust";
import { matchesTenantPolicyCredential } from "./tenant-policy-credential";
import { recordUpstreamOutcome } from "./upstream-health-recorder";
import { readToolConfigExtension } from "./tool-config-extensions";
import { auditConnectionAccountUse } from "./connection-account-audit";
import type { fetchConnectionToken } from "./handler-connection-credentials";
import { readUpstreamCreateTaskResult } from "./upstream-task-ids";
import { linkUpstreamTask } from "./upstream-task-links";
import type { ToolExecutionContext, RpcToolResult } from "./handler-types";
import {
	TEDIX_KERNEL_RUN_META_KEY,
	TEDIX_WORK_ITEM_META_KEY,
	TEDIX_TRACE_BUNDLE_META_KEY,
	metaString,
} from "./handler-request-context";
import type { McpTransportConnection } from "./mcp-transport-connect";
import { namespaceAggregateTediTaskLinkage } from "./mcp-transport-tedi-tasks";

/** The upstream CallToolResult fields the MCP transport reads. */
export type UpstreamCallToolResult = {
	content?: Array<{ type: string; text: string }>;
	isError?: boolean;
	_meta?: Record<string, unknown>;
	[key: string]: unknown;
};

/** A completed upstream tools/call whose result the result stage shapes. */
export type McpTransportUpstreamResult = {
	kind: "upstream";
	rpcResult: { result: UpstreamCallToolResult };
};

/**
 * Calls the upstream tool: identity probes, the durable tedi inject hook,
 * the SDK client call with reauthorization, input_required and upstream
 * task handoff. Returns an early result or the upstream CallToolResult.
 */
export async function callMcpTransport(
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	connection: McpTransportConnection,
	credentials: { fetchConnectionToken: typeof fetchConnectionToken },
	signal: AbortSignal,
): Promise<RpcToolResult | McpTransportUpstreamResult> {
	const {
		mcpServerUrl,
		mcpToolName,
		timeout,
		fetcher,
		serviceBinding,
		managedMcpUrl,
		toolGateway,
		params,
		headers,
		managedTediHost,
		usesInternalTediServiceBinding,
		usesModernOnlyDocsServiceBinding,
		callerTrustTier,
		forwardLabel,
		forwardedCredential,
		probeCredential,
		selectedCredential,
		verifiedPolicyToken,
		credentialReceipt,
		outboundTrace,
		outboundTraceparent,
	} = connection;
	if (ctx.prepareIdentityProbe) {
		if (!probeCredential || !ctx.env.PLATFORM_SERVICE_TOKEN)
			return {
				status: 403,
				data: { error: "Verified connection identity unavailable" },
			};
		if (!(await ctx.prepareIdentityProbe.revalidate()))
			return {
				status: 403,
				data: { error: "Reviewed identity profile changed" },
			};
		const { prepareUpstreamIdentityProbe, UpstreamIdentityProbeUnavailable } =
			await import("./upstream-identity-probe");
		let digest: string | null;
		try {
			digest = await prepareUpstreamIdentityProbe({
				url: mcpServerUrl,
				fetcher,
				headers,
				modernOnly: false,
				signal,
				timeoutMs: timeout,
				profile: ctx.prepareIdentityProbe.profile,
				binding: JSON.stringify([
					ctx.prepareIdentityProbe.binding,
					probeCredential,
				]),
				secret: ctx.env.PLATFORM_SERVICE_TOKEN,
			});
		} catch (error) {
			if (!(error instanceof UpstreamIdentityProbeUnavailable)) throw error;
			return {
				status: 503,
				data: {
					error:
						"Provider identity could not be checked because the provider was unavailable; retry shortly",
					retryable: true,
				},
			};
		}
		return digest
			? {
					status: 200,
					data: {
						accountRevisionDigest: digest,
						credentialSummary: {
							scope: probeCredential.scope,
							...(probeCredential.connectionInstanceId
								? {
										connectionInstanceId: probeCredential.connectionInstanceId,
									}
								: {}),
						},
					},
				}
			: {
					status: 403,
					data: { error: "Provider identity could not be verified" },
				};
	}
	// Durable turns acknowledge through the existing inject hook before the
	// gateway deadline. Native Tasks polls top-level calls; nested Code Mode
	// calls receive the stable pending receipt without holding the gateway.
	// Evaluation admission is enforced by the native MCP tool, not inject.
	// Even malformed evaluation requests must reach that validation boundary.
	if (
		usesInternalTediServiceBinding &&
		mcpToolName === "run_tedi_turn" &&
		!Object.hasOwn(params, "evaluation")
	) {
		const injectUrl = new URL(mcpServerUrl);
		injectUrl.pathname = "/hooks/inject";
		injectUrl.search = "";
		const explicitClientRequestId =
			typeof params.client_request_id === "string"
				? params.client_request_id.trim()
				: "";
		const injectResponse = await fetcher(injectUrl.toString(), {
			method: "POST",
			headers,
			body: JSON.stringify({
				...stripMemberOnlyInjectFields(params, callerTrustTier),
				...(ctx.traceId ? { trace_id: ctx.traceId } : {}),
				async: true,
				client_request_id:
					explicitClientRequestId || ctx.executionId || ctx.requestId,
			}),
			signal,
		});
		const bodyText = await injectResponse.text();
		let data: unknown;
		try {
			data = JSON.parse(bodyText);
		} catch {
			return {
				data: {
					error: `Invalid response from tedi inject hook: ${bodyText.slice(0, 500)}`,
				},
				status: injectResponse.ok ? 502 : injectResponse.status,
			};
		}
		if (!injectResponse.ok) {
			return { data, status: injectResponse.status };
		}
		const normalizedData =
			injectResponse.status === 202 && isRecord(data) && data.accepted === true
				? { ...data, ok: true, pending: true, assistant: null }
				: data;
		return {
			data: namespaceAggregateTediTaskLinkage(normalizedData, config),
			status: 200,
		};
	}

	// Detect legacy SSE transport (URL path ends with /sse)
	const isLegacySse = (() => {
		try {
			return new URL(mcpServerUrl).pathname.endsWith("/sse");
		} catch {
			return false;
		}
	})();
	if (isLegacySse) {
		return {
			data: {
				error:
					"Unsupported MCP transport: Tedix requires sessionless MCP 2026-07-28 Streamable HTTP",
			},
			status: 400,
		};
	}

	// The SDK v2 client negotiates the era (2026-07-28 sessionless, else
	// the November 2025 initialize/session flow) and owns the wire;
	// see ./upstream-mcp-client. Loaded on first proxied call so the
	// client stays off the Worker startup path.
	const { callUpstreamMcpTool } = await import("./upstream-mcp-client");
	const connectionAuth = config.auth;
	const connectionId =
		connectionAuth?.type === "connection"
			? connectionAuth.connectionId
			: undefined;
	if (
		ctx.expectedPolicyProbe &&
		(!probeCredential ||
			!verifiedPolicyToken ||
			!ctx.env.PLATFORM_SERVICE_TOKEN)
	)
		return {
			status: 403,
			data: { error: "Verified provider identity unavailable" },
		};
	const providerArgsDigest = ctx.expectedPolicyProbe
		? await sha256Hex(JSON.stringify(params))
		: null;
	const upstreamStartedAt = Date.now();
	const upstream = await callUpstreamMcpTool({
		url: mcpServerUrl,
		fetcher,
		headers,
		toolName: mcpToolName,
		clientSupportsTasks: ctx.clientSupportsTasks === true,
		...(ctx.expectedPolicyProbe &&
		probeCredential &&
		ctx.env.PLATFORM_SERVICE_TOKEN
			? {
					identityProbe: {
						profile: ctx.expectedPolicyProbe.profile,
						binding: JSON.stringify([
							ctx.expectedPolicyProbe.binding,
							probeCredential,
						]),
						expectedDigest: ctx.expectedPolicyProbe.expectedDigest,
						secret: ctx.env.PLATFORM_SERVICE_TOKEN,
						revalidate: async () =>
							!!providerArgsDigest &&
							(await sha256Hex(JSON.stringify(params))) ===
								providerArgsDigest &&
							(await ctx.expectedPolicyProbe!.revalidate()),
					},
				}
			: {}),
		reauthorize: connectionId
			? async () => {
					const result = await credentials.fetchConnectionToken(
						ctx,
						connectionId,
						connectionAuth?.credentialScope ?? connectionAuth?.scope,
						connectionAuth?.scopes,
						(readToolConfigExtension(config, "_aggregateConnectionLabel") as
							| string
							| undefined) ?? ctx.connectionLabel,
						connectionAuth?.credentialPreference,
						params,
					);
					if (
						ctx.expectedPolicyCredential &&
						(!matchesTenantPolicyCredential(
							ctx.expectedPolicyCredential,
							result.selectedCredential,
							ctx.expectedPolicyCredential.accountRevisionDigest ?? "",
						) ||
							result.token !== verifiedPolicyToken)
					)
						return {
							status: 403,
							error:
								"Reviewed account or credential changed; the call was not replayed",
						};
					if (
						ctx.expectedPolicyProbe &&
						(result.token !== verifiedPolicyToken ||
							JSON.stringify(result.selectedCredential) !==
								JSON.stringify(probeCredential) ||
							!(await ctx.expectedPolicyProbe.revalidate()))
					)
						return {
							status: 403,
							error:
								"Reviewed identity or policy changed; the call was not replayed",
						};
					return result.token
						? undefined
						: {
								status: result.status ?? 403,
								error:
									"Connection access changed while awaiting provider input; the call was not replayed",
							};
				}
			: undefined,
		args: params,
		toolInputSchema: ctx.toolInputSchema,
		readOnly: ctx.readOnlyHint === true,
		modernMeta: {
			...(outboundTraceparent ? outboundTrace : {}),
			...(managedTediHost
				? Object.fromEntries(
						[
							TEDIX_KERNEL_RUN_META_KEY,
							TEDIX_WORK_ITEM_META_KEY,
							TEDIX_TRACE_BUNDLE_META_KEY,
						].flatMap((key) => {
							const value = metaString(ctx.requestMeta, key);
							return value ? [[key, value.slice(0, 512)]] : [];
						}),
					)
				: {}),
		},
		legacyMeta: outboundTraceparent ? outboundTrace : undefined,
		// TEDI_SERVICE is a first-party binding to the one certified tedi
		// runtime, whose MCP edge is always deployed with the current modern
		// protocol. Docs is likewise a first-party modern-only MCP service:
		// its entrypoint rejects initialize before auth dispatch.
		modernOnly:
			usesInternalTediServiceBinding || usesModernOnlyDocsServiceBinding,
		signal,
		timeoutMs: timeout,
	});
	// A caller who gave up says nothing about the server.
	if (!ctx.signal?.aborted)
		await recordUpstreamOutcome({
			env: ctx.env,
			organizationId:
				ctx.callerIdentity?.organizationId ?? ctx.app.organizationId,
			appId: ctx.appId,
			startedAt: upstreamStartedAt,
			outcome: upstream,
		});
	if (!upstream.ok) {
		ctx.signal?.throwIfAborted();
		return {
			data: {
				error: upstream.error,
				...(upstream.providerStatus !== undefined
					? { providerStatus: upstream.providerStatus }
					: {}),
				...(upstream.providerCode
					? { providerCode: upstream.providerCode }
					: {}),
				...(upstream.providerReason
					? { providerReason: upstream.providerReason }
					: {}),
				...(upstream.providerStage
					? { providerStage: upstream.providerStage }
					: {}),
				...(upstream.retrySafe !== undefined
					? { retrySafe: upstream.retrySafe }
					: {}),
			},
			status: upstream.status,
		};
	}
	const upstreamProtocol = upstream.era;
	const rpcResult = { result: upstream.result as UpstreamCallToolResult };
	const inputRequired = readInputRequiredResult(rpcResult.result);
	if (selectedCredential)
		await auditConnectionAccountUse(
			ctx,
			selectedCredential,
			new URL(mcpServerUrl).hostname,
			inputRequired
				? "mcp_input_required"
				: rpcResult.result?.isError
					? "mcp_error"
					: "mcp_result",
		);

	// An input_required result the edge could not fulfil agent-in-the-loop
	// (e.g. a sampling request that needs a model, or a booleans-only
	// confirm the filler fails closed on) surfaces as 428 so a capable
	// caller can still resolve it. Nothing executed upstream.
	if (inputRequired) {
		return {
			data: {
				error: `Upstream tool "${mcpToolName}" requires caller-provided input before it will execute (resultType "input_required"); the call was NOT executed. Retry echoing inputResponses + requestState to resolve it.`,
				resultType: MCP_RESULT_TYPE_INPUT_REQUIRED,
				...(inputRequired.inputRequests
					? { inputRequests: inputRequired.inputRequests }
					: {}),
				...(inputRequired.requestState
					? { requestState: inputRequired.requestState }
					: {}),
			},
			status: 428,
		};
	}
	// Upstream MCP Tasks (2026-07-28): a task-capable upstream may answer
	// tools/call with CreateTaskResult. The caller gets a gateway-owned
	// `upstream-<uuid>` task id; the aggregate tasks/* surface maps it back
	// to the upstream id and re-checks this call's credential owner on every
	// poll. Without client opt-in — or on a legacy-era upstream, whose
	// protocol revision has no tasks/* vocabulary to poll with — the
	// upstream's task record surfaces as plain data below.
	const upstreamCreated = readUpstreamCreateTaskResult(rpcResult.result);
	if (
		upstreamCreated &&
		ctx.clientSupportsTasks === true &&
		upstreamProtocol === "modern_2026"
	) {
		const organizationId =
			ctx.callerIdentity?.organizationId ?? ctx.app.organizationId;
		if (organizationId) {
			const meta = (rpcResult.result as Record<string, unknown> | undefined)
				?._meta as Record<string, unknown> | undefined;
			const usage = meta?.usage as { totalTokens?: number } | undefined;
			const linked = await linkUpstreamTask({
				env: ctx.env,
				appId: ctx.app?.id ?? ctx.appId,
				organizationId,
				toolId: ctx.toolId,
				requestId: ctx.requestId,
				url: mcpServerUrl,
				created: upstreamCreated,
				authKind: toolGateway
					? "gateway"
					: serviceBinding
						? "service"
						: managedMcpUrl
							? "managed"
							: config.auth?.type === "connection"
								? "connection"
								: config.auth?.type === "header"
									? "static"
									: "none",
				connectionLabel: forwardLabel,
				credentialOwner: forwardedCredential?.selectedCredential,
				callerIdentity: ctx.callerIdentity,
			});
			if (linked.task) {
				return {
					data: linked.data,
					status: 200,
					upstreamTask: linked.task,
					tokensUsed: usage?.totalTokens,
					...(credentialReceipt ? { credentialReceipt } : {}),
				};
			}
		}
	}

	return { kind: "upstream", rpcResult };
}
