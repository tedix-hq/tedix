import { applyInputSchemaDefaults } from "@tedix/mcp-shared/schema-normalization";
import { jsonSchemaToInputSchema } from "./utils/schema";
import { readProjection, withReadDetail } from "./read-detail";
import { hashArguments } from "@tedix/agent-governance/hash";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { isModernMcpRequest } from "@tedix/mcp-shared/protocol";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	CodeModeAuthorizationError,
	assertCodeModeInnerToolAuthorized,
} from "./codemode-auth";
import {
	CODEMODE_INNER_PAYLOAD_BUDGET_CHARS,
	CodeModePayloadBudgetError,
	type CodeModeExecutionRefs,
} from "./codemode-execution";
import { innerToolError } from "./codemode-results";
import { emitCodeModeAuthorizationDenied } from "./codemode-telemetry";
import { codeModeToolInputSchema } from "./codemode-tool-schema";
import {
	CONNECT_PAYMENT_DENIED,
	isNonPayingConnection,
	hasPaymentProof,
} from "./connect-payment-policy";
import { admitGatewayCall, type recordGatewayRefusal } from "./gateway-guard";
import type { ToolGatewayRouteState } from "./handler-types";
import type { AppTool, ServerContext } from "./server-context";
import { resolveHumanPolicyReplay } from "./tenant-human-replay";
import { resolveNativePolicyCandidate } from "./tenant-native-candidate";
import { tenantMachinePolicyFallbackBlocked } from "./tenant-policy-fallback";
import {
	resolveTenantProfileCandidate,
	tenantProfileCandidateIsBounded,
} from "./tenant-profile-candidate";
import { preflightSecretEgress } from "./tool-execution-preflight";
import { getJsonSize } from "./utils/analytics";

export type RefuseCodeModeInnerTool = (
	args: Record<string, unknown>,
	gate: Parameters<typeof recordGatewayRefusal>[1],
	reason: string,
) => Promise<unknown>;

export function assertCodeModeArgumentShape(
	tool: AppTool,
	toolName: string,
	args: Record<string, unknown>,
): void {
	if (
		isRecord(args) &&
		isRecord(args.args) &&
		!Object.hasOwn(codeModeToolInputSchema(tool).properties ?? {}, "args")
	) {
		throw new Error(
			`${toolName}: pass inputs at the top level, not under args. Call ${toolName}({ ...inputs }) instead of ${toolName}({ args: { ...inputs } }).`,
		);
	}
}

export async function admitCodeModeInnerTool({
	serverCtx,
	tool,
	executionRefs,
	namespace,
	toolName,
	args,
	annotations,
	refuse,
}: {
	serverCtx: ServerContext;
	tool: AppTool;
	executionRefs: CodeModeExecutionRefs;
	namespace: string;
	toolName: string;
	args: Record<string, unknown>;
	annotations: Parameters<typeof admitGatewayCall>[0]["annotations"];
	refuse: RefuseCodeModeInnerTool;
}) {
	if (executionRefs.approvalResult)
		throw new Error("Destructive approval pending");
	const { _meta, ...provided } = args;
	const rpc = tool.config?.transport === "rpc" && isRecord(tool.inputSchema);
	const toolArgs = rpc
		? applyInputSchemaDefaults(provided, tool.inputSchema)
		: provided;
	const inlineExtra = isRecord(_meta) ? { _meta } : undefined;
	const callPayloadChars = getJsonSize(toolArgs);
	if (
		executionRefs.innerPayloadChars + callPayloadChars >
		CODEMODE_INNER_PAYLOAD_BUDGET_CHARS
	) {
		if (!executionRefs.payloadBudgetRefusalRecorded) {
			executionRefs.payloadBudgetRefusalRecorded = true;
			await refuse(args, "budget", "payload_budget_exceeded");
		}
		throw new CodeModePayloadBudgetError(
			`Code Mode execution budget exceeded: inner calls already moved ${executionRefs.innerPayloadChars} chars of arguments and results (limit ${CODEMODE_INNER_PAYLOAD_BUDGET_CHARS}); this call needs about ${callPayloadChars} more. Narrow the projections or split the program; calls that already ran are listed in toolReceipts.`,
		);
	}
	executionRefs.innerPayloadChars += callPayloadChars;
	const secretEgress = await preflightSecretEgress(
		serverCtx,
		tool,
		toolArgs,
		executionRefs.returnedOpaqueByNamespace.get(namespace),
	);
	if (secretEgress.denial) throw innerToolError(secretEgress.denial);
	if (
		isNonPayingConnection(serverCtx.connectionAppSlug ?? serverCtx.appSlug) &&
		hasPaymentProof(undefined, inlineExtra?._meta)
	) {
		throw new Error(CONNECT_PAYMENT_DENIED);
	}
	const candidate =
		(await resolveTenantProfileCandidate(serverCtx, tool, toolArgs)) ??
		(await resolveHumanPolicyReplay(
			serverCtx,
			tool,
			toolArgs,
			inlineExtra?._meta?.["com.tedix/approvalRequestId"] ??
				executionRefs.approvalExtra?._meta?.["com.tedix/approvalRequestId"],
		).catch(() => null));
	const nativeCandidate = await resolveNativePolicyCandidate(
		serverCtx,
		tool,
		toolArgs,
	).catch(() => null);
	if (
		!candidate &&
		!nativeCandidate &&
		(await tenantMachinePolicyFallbackBlocked(serverCtx, tool))
	)
		throw new Error(
			"The organization's tool policy could not be verified; no action was executed.",
		);
	if (candidate?.effect.disposition === "deny")
		throw new Error("The organization's tool policy denies this action.");
	const bounded =
		!!candidate && tenantProfileCandidateIsBounded(candidate, tool);
	const effectiveCandidate =
		candidate && !bounded && candidate.effect.disposition === "allow"
			? {
					...candidate,
					effect: { ...candidate.effect, disposition: "ask" as const },
				}
			: candidate;
	try {
		assertCodeModeInnerToolAuthorized(
			serverCtx,
			tool,
			namespace,
			toolArgs,
			bounded,
		);
	} catch (error) {
		if (error instanceof CodeModeAuthorizationError) {
			executionRefs.authorizationDenial ??= error;
			emitCodeModeAuthorizationDenied(
				serverCtx,
				tool,
				namespace,
				args ?? {},
				error,
				executionRefs.executionId,
			);
		}
		throw error;
	}
	const approvalExtra = {
		_meta: {
			...executionRefs.approvalExtra?._meta,
			...(inlineExtra?._meta?.["com.tedix/approvalRequestId"]
				? {
						"com.tedix/approvalRequestId":
							inlineExtra._meta["com.tedix/approvalRequestId"],
					}
				: {}),
		},
	};
	const toolGateway: ToolGatewayRouteState = {};
	const admission = await admitGatewayCall({
		agent:
			executionRefs.ownerHostSession && serverCtx.callerIdentity
				? {
						...serverCtx,
						callerIdentity: {
							...serverCtx.callerIdentity,
							ownerHostSessionId: executionRefs.ownerHostSession.sessionId,
						},
					}
				: serverCtx,
		tool,
		annotations,
		args: toolArgs,
		toolName,
		surface: "mcp_codemode",
		toolGateway,
		approval: {
			toolName,
			// Only parked calls cross from Code Mode to native MCP. Refuse a
			// lossy replay before asking someone to approve a different target.
			checkReplayInput: rpc
				? async () => {
						const schema = jsonSchemaToInputSchema(
							codeModeToolInputSchema(withReadDetail(tool)),
							{
								toolId: tool.toolId,
								readDetail: readProjection(tool) !== undefined,
								lenient: false,
							},
						);
						const checked = await schema["~standard"].validate(toolArgs);
						if (checked.issues)
							return checked.issues[0]?.message ?? "Invalid input";
						const extra = Object.keys(toolArgs).filter(
							(key) => !Object.hasOwn(checked.value, key),
						);
						if (extra.length) return `Unsupported input: ${extra.join(", ")}`;
						return null;
					}
				: undefined,
			// Replaying a partially executed program could repeat writes.
			allowSyncMrtr:
				isModernMcpRequest(executionRefs.approvalExtra?._meta) &&
				executionRefs.rpcCallCount === 0 &&
				executionRefs.replayUnsafeBuiltinCalls === 0,
			autoConfirmAgent:
				serverCtx.callerIdentity?.authType === "tedi" ||
				serverCtx.callerIdentity?.authType === "service",
			args: toolArgs,
			tenantPolicyCandidate: effectiveCandidate ?? undefined,
			nativePolicyCandidate: nativeCandidate ?? undefined,
			extra: approvalExtra,
			requestBinding: executionRefs.approvalSource
				? await sha256Hex(
						JSON.stringify([executionRefs.approvalSource, toolArgs]),
					)
				: undefined,
			// Same function as the change record's argsHash.
			...(executionRefs.approvalSource
				? { requestBindingArgsHash: await hashArguments(toolArgs) }
				: {}),
		},
	});
	return {
		admission,
		approvalExtra,
		candidate,
		inlineExtra,
		nativeCandidate,
		secretEgress,
		toolGateway,
	};
}
