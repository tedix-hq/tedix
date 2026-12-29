import { HOME_CALL_META_KEYS } from "./home-connection-binding";
import {
	boundedStep,
	GatewayStepDeadlineError,
	requestPhaseTimings,
} from "./phase-timings";
import { createMcpLogger } from "../log";
import { nativeCatalogToolMeta } from "./registration/bootstrap";
import { resolveHumanPolicyReplay } from "./tenant-human-replay";
import { resolveNativePolicyCandidate } from "./tenant-native-candidate";
import { tenantMachinePolicyFallbackBlocked } from "./tenant-policy-fallback";
import {
	resolveTenantProfileCandidate,
	tenantProfileCandidateIsBounded,
} from "./tenant-profile-candidate";
import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { parseAdapterScope } from "@tedix/api-contract/schemas/tool-adapter-scope";
import type { ResultStrategy } from "@tedix/api-contract/schemas/tool-result-strategy";
import { type ToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { clientSupportsTasks } from "@tedix/mcp-shared/tasks";
import { isApprovedReplayCall } from "./owner-tool-approval";
import { textToolRequestBinding } from "./destructive-approval-schema";
import {
	type ToolCallback,
	wrapToolCallTelemetry,
} from "./middleware/telemetry";
import { attachPaymentResponseMeta, checkToolPayment } from "./payments";
import { getToolPaymentPolicy } from "./payments-policy";
import { settleToolPayment } from "./payments-settlement";
import type { AppTool, ServerContext } from "./server-context";
import { executeTool } from "./tool-execution";
import { preflightSecretEgress } from "./tool-execution-preflight";
import type { ToolGatewayRouteState } from "./handler-types";
import { guardGatewayCall, recordGatewayRefusal } from "./gateway-guard";
import {
	setWireToolClassDeclaration,
	toolApprovalMetadata,
} from "./tool-risk-policy";
import {
	deferTaskHandleOutputValidation,
	projectNativeOutputEvidence,
	type ToolInputStandardSchema,
} from "./utils/schema";
import {
	forPersonalAgentOperation,
	runPersonalAgentOperation,
} from "./personal-agent-operations";
import { resolveToolRequestMeta } from "./tool-registration";
import {
	deriveSecuritySchemes,
	enforceNativeToolScopeGate,
} from "./tool-registration-policy";
const log = createMcpLogger("mcp.tool_registration");

/**
 * Register a text-only tool (no widget, no resources).
 *
 * Uses server.registerTool() (not the deprecated server.tool()) to support
 * the full config object: title, outputSchema, annotations, and _meta.
 *
 * Long-running operations should return workflow/job handles through normal
 * tool output. Do not use SDK v1 `experimental.tasks` here: the current MCP
 * Tasks extension has a different negotiation and polling model.
 */
export async function registerTextOnlyTool(
	agent: ServerContext,
	tool: AppTool,
	inputSchema: ToolInputStandardSchema,
	annotations?: ToolAnnotations,
	outputSchema?: StandardSchemaWithJSON,
): Promise<void> {
	const toolTypeId = tool.toolTypeId;
	if (!toolTypeId) {
		log.error("Skipping tool without a type", {
			event: "tool_registration.missing_type",
			appId: agent.appId,
			toolName: tool.toolId,
			outcome: "misconfigured",
		});
		return;
	}

	// Build _meta for text-only tools (D1 metadata, invocationStatus, visibility, securitySchemes)
	const meta = nativeCatalogToolMeta(tool);

	// securitySchemes — per-tool auth declaration for ChatGPT
	const secSchemes = deriveSecuritySchemes(
		tool,
		agent.appMetadata?.mcpConfig as Record<string, unknown> | undefined,
	);
	if (secSchemes) {
		meta.securitySchemes = secSchemes;
	}

	// Parse invocationStatus from dedicated column, falling back to config
	const invocationStatus = (tool.invocationStatus ??
		(tool.config as Record<string, unknown> | null)?.invocationStatus) as {
		invoking?: string;
		invoked?: string;
	} | null;
	if (invocationStatus?.invoking) {
		meta["openai/toolInvocation/invoking"] = invocationStatus.invoking;
	}
	if (invocationStatus?.invoked) {
		meta["openai/toolInvocation/invoked"] = invocationStatus.invoked;
	}

	// Visibility
	if (tool.visibility) {
		meta["openai/visibility"] = tool.visibility;
	}

	// Tedix namespace — tool provenance metadata for the MCP plugin
	meta["com.tedix/appSlug"] = agent.appSlug ?? "unknown";
	meta["com.tedix/toolTypeId"] = tool.toolTypeId ?? "unknown";
	// Provenance comes from the configured connection, never upstream _meta.
	delete meta["com.tedix/connectedTool"];
	for (const key of HOME_CALL_META_KEYS) delete meta[key];
	Object.assign(meta, {
		...toolApprovalMetadata(tool, agent.env?.ENVIRONMENT === "development"),
		...meta,
	});
	setWireToolClassDeclaration(meta, tool);
	const paymentPolicy = getToolPaymentPolicy(tool);
	if (paymentPolicy) {
		meta["x-tedix/paymentRequired"] = true;
		// agents-x402 discovery extension: Cloudflare buyer agents read these
		// two keys from tools/list to compare prices before calling.
		meta["agents-x402/paymentRequired"] = true;
		const priceUSD = Number(paymentPolicy.amount);
		if (Number.isFinite(priceUSD)) {
			meta["agents-x402/priceUSD"] = priceUSD;
		}
	}
	if (tool.widgetKey) {
		meta["com.tedix/hasWidget"] = true;
		meta["com.tedix/widgetKey"] = tool.widgetKey;
	}
	const transport = (tool.config as Record<string, unknown> | null)?.transport;
	if (transport === "mcp" || transport === "external") {
		meta["com.tedix/transport"] = transport;
	}

	// Standard synchronous tool registration
	const cb: ToolCallback = async (args, ctx) => {
		const signal = ctx.mcpReq?.signal;
		signal?.throwIfAborted();
		const timings = requestPhaseTimings(agent.ctx);
		const extra = {
			_meta: resolveToolRequestMeta(ctx.mcpReq?._meta, agent.requestMeta),
		};
		const secretEgress = await timings.measure("policy", () =>
			timings.step("secret_egress", () =>
				preflightSecretEgress(agent, tool, args),
			),
		);
		if (secretEgress.denial) {
			await recordGatewayRefusal(
				{ agent, tool, annotations, args },
				"secret_egress",
				"secret_egress_denied",
			);
			return secretEgress.denial;
		}
		const candidate = await timings.measure("policy", () =>
			timings.step(
				"tenant_policy_candidate",
				async () =>
					(await resolveTenantProfileCandidate(agent, tool, args)) ??
					(await resolveHumanPolicyReplay(
						agent,
						tool,
						args,
						extra._meta?.["com.tedix/approvalRequestId"],
					).catch(() => null)),
			),
		);
		// A policy lookup that outlasts its deadline cannot clear the call, so the
		// call is refused before any side effect, as for any other failed lookup.
		let nativeCandidateTimedOut = false;
		const nativeCandidate = await timings.measure("policy", () =>
			boundedStep(agent, "native_policy_candidate", () =>
				resolveNativePolicyCandidate(agent, tool, args),
			).catch((error: unknown) => {
				nativeCandidateTimedOut = error instanceof GatewayStepDeadlineError;
				return null;
			}),
		);
		if (
			!candidate &&
			!nativeCandidate &&
			(nativeCandidateTimedOut ||
				(await timings.measure("policy", () =>
					boundedStep(agent, "tenant_policy_fallback", () =>
						tenantMachinePolicyFallbackBlocked(agent, tool),
					).catch(() => true),
				)))
		) {
			await recordGatewayRefusal(
				{ agent, tool, annotations, args },
				"tool_scope",
				"tenant_policy_unavailable",
			);
			return {
				isError: true,
				content: [
					{
						type: "text",
						text: "The organization's tool policy could not be verified; no action was executed.",
					},
				],
			};
		}
		if (candidate?.effect.disposition === "deny") {
			await recordGatewayRefusal(
				{ agent, tool, annotations, args },
				"tool_scope",
				"tenant_policy_denied",
			);
			return {
				isError: true,
				content: [
					{
						type: "text",
						text: "The organization's tool policy denies this action.",
					},
				],
			};
		}
		const bounded =
			!!candidate && tenantProfileCandidateIsBounded(candidate, tool);
		const effectiveCandidate =
			candidate && !bounded && candidate.effect.disposition === "allow"
				? {
						...candidate,
						effect: { ...candidate.effect, disposition: "ask" as const },
					}
				: candidate;
		// Scope gate first (mirrors the Code Mode inner-tool order): close the
		// gap where code-built home__* tools, merged after enforceMcpAccess,
		// reach the native dispatch with no request-level scope check.
		const scopeDenial = enforceNativeToolScopeGate(agent, tool, {
			args,
			verifiedBoundedCall: bounded,
		});
		if (scopeDenial) {
			await recordGatewayRefusal(
				{ agent, tool, annotations, args },
				"tool_scope",
				"native_tool_scope_denied",
			);
			return scopeDenial;
		}

		return runPersonalAgentOperation(agent, async (personalAgentOperation) => {
			const toolGateway: ToolGatewayRouteState = {};
			const guarded = await guardGatewayCall(
				{
					agent,
					tool,
					annotations,
					args,
					toolGateway,
					approval: {
						args,
						extra,
						tenantPolicyCandidate: effectiveCandidate ?? undefined,
						nativePolicyCandidate: nativeCandidate ?? undefined,
						// An elicited answer approves only this exact call.
						...(await textToolRequestBinding(tool, args)),
						personalAgentOperation,
					},
				},
				async (
					executionArgs,
					verifiedHomeAgentPrincipalId,
					verifiedOwnerToolUserId,
					skillConsentCredential,
					verifiedHomeConnection,
					verifiedOwnerToolAgent,
				) => {
					signal?.throwIfAborted();
					const payment = await checkToolPayment({
						agent,
						tool,
						args: executionArgs,
						extra,
					});
					if (!payment.paid) return payment.result;
					const callAgent = forPersonalAgentOperation(
						agent,
						personalAgentOperation,
					);

					const result = await timings.measure("handler", () =>
						executeTool(callAgent, tool, executionArgs, {
							signal,
							adapterScope: parseAdapterScope(tool.adapterScope),
							resultStrategy:
								(tool.resultStrategy as ResultStrategy) ?? "merge",
							// An operation needs its answer, not a handle to poll.
							clientSupportsTasks:
								!personalAgentOperation.claim &&
								clientSupportsTasks(extra?._meta),
							homeApprovedCall: isApprovedReplayCall(agent, { extra }),
							verifiedHomeAgentPrincipalId,
							verifiedOwnerToolUserId,
							verifiedHomeConnection,
							verifiedOwnerToolAgent,
							expectedPolicyCredential: skillConsentCredential,
							secretEgressDecision: secretEgress.decision,
							toolGateway,
							...(nativeCandidate
								? { expectedNativePolicyRevalidate: nativeCandidate.revalidate }
								: {}),
							...(candidate ? { expectedPolicyProbe: candidate.probe } : {}),
						}),
					);
					if (result.isError) return result;
					const settlement = await timings.measure("persistence", () =>
						settleToolPayment(agent, payment.settlement),
					);
					if (!settlement.settled) return settlement.result;
					return attachPaymentResponseMeta(
						projectNativeOutputEvidence(result, tool.outputSchema),
						settlement.paymentResponse ?? payment.paymentResponse,
					);
				},
			);
			return guarded.failure ?? guarded.result!;
		});
	};

	const telemetryCb = wrapToolCallTelemetry(tool.toolId, agent, cb, tool);
	const outputCb: ToolCallback = async (args, ctx) =>
		deferTaskHandleOutputValidation(
			await telemetryCb(args, ctx),
			clientSupportsTasks(
				resolveToolRequestMeta(ctx.mcpReq?._meta, agent.requestMeta),
			),
		);
	const registeredTool = agent.server.registerTool(
		tool.toolId,
		{
			title: tool.title,
			description: tool.description ?? tool.title,
			inputSchema,
			...(outputSchema && { outputSchema }),
			...(tool.icons ? { icons: tool.icons } : {}),
			...(annotations && { annotations }),
			...(Object.keys(meta).length > 0 && { _meta: meta }),
		},
		(outputSchema ? outputCb : telemetryCb) as unknown as Parameters<
			typeof agent.server.registerTool
		>[2],
	);

	agent.registeredTools.set(tool.toolId, registeredTool);
	agent.appToolIds.add(tool.toolId);
	agent.loadedTools.set(tool.toolId, tool);
}
