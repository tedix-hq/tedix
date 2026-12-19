import { resolveToolTrustLabel } from "@tedix/mcp-shared/content-sanitize";
import { resolveHumanPolicyReplay } from "./tenant-human-replay";
import {
	resolveNativePolicyCandidate,
	tenantMachinePolicyFallbackBlocked,
} from "./tenant-native-candidate";
import {
	resolveTenantProfileCandidate,
	tenantProfileCandidateIsBounded,
} from "./tenant-profile-candidate";
import type {
	CatalogToolAnnotations,
	projectedToolIdentity,
} from "./codemode-catalog-entries";
import {
	CodeModeAuthorizationError,
	assertCodeModeInnerToolAuthorized,
} from "./codemode-auth";
import { type CallToolResult } from "@modelcontextprotocol/server";
import { buildIdenticalCallKey } from "@tedix/tedi-codemode-core/failure-budget";
import {
	withCompletionEvidence,
	buildCompletionEvidence,
} from "@tedix/api-contract/schemas/execution-evidence";
import {
	type ActionReceipt,
	ACTION_RECEIPT_META_KEY,
} from "@tedix/api-contract/utils/action-receipt";
import { recordFrom } from "./codemode-ui-normalize";
import { type ServerContext, type AppTool } from "./server-context";
import { codeModeAnalyticsSessionId } from "./caller-identity-resolution";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getJsonSize } from "./utils/analytics";
import { admitGatewayCall, type recordGatewayRefusal } from "./gateway-guard";
import { resolveWireAnnotations } from "./tool-registration-policy";
import {
	CONNECT_PAYMENT_DENIED,
	isNonPayingConnection,
	hasPaymentProof,
} from "./connect-payment-policy";
import { parseAdapterScope } from "@tedix/api-contract/schemas/tool-adapter-scope";
import type { ResultStrategy } from "@tedix/api-contract/schemas/tool-result-strategy";
import { callToolResultText } from "./governance";
import { isApprovedReplayCall } from "./owner-tool-approval";
import { isModernMcpRequest } from "@tedix/mcp-shared/protocol";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { hashArguments } from "@tedix/agent-governance/hash";
import { INPUT_REQUIRED_META_KEY } from "./mrtr";
import { checkToolPayment, attachPaymentResponseMeta } from "./payments";
import { settleToolPayment } from "./payments-settlement";
import { executeTool } from "./tool-execution";
import { preflightSecretEgress } from "./tool-execution-preflight";
import type { ToolGatewayRouteState } from "./handler-types";
import { collectReturnedOpaqueValues } from "./utils/secret-egress-scan";
import {
	CONNECTED_CREDENTIAL_META_KEY,
	collectCodeModeCollectionRead,
	collectCodeModeReadObservation,
	attachCodeModeWidgetMetadata,
} from "./codemode-results";
import {
	CREDENTIAL_MISSING_META_KEY,
	unwrapCallToolResult,
} from "@tedix/mcp-shared/tool-result";
import {
	runSerializedSideEffect,
	CODEMODE_INNER_PAYLOAD_BUDGET_CHARS,
	CodeModePayloadBudgetError,
	type CodeModeExecutionRefs,
} from "./codemode-execution";
import {
	codeModeTailContext,
	writeCodeModeLog,
	writeCodeModeAnalytics,
	emitCodeModeAuthorizationDenied,
} from "./codemode-telemetry";
import { codeModeToolInputSchema } from "./codemode-tool-schema";

function isSideEffectfulTool(
	annotations: CatalogToolAnnotations | null,
): boolean {
	return annotations?.readOnlyHint !== true;
}

function innerToolError(result: CallToolResult): Error {
	const detail = recordFrom(result._meta?.["tedix/error"]);
	return Object.assign(new Error(callToolResultText(result)), {
		...(typeof detail?.code === "string" ? { code: detail.code } : {}),
		...(typeof detail?.status === "number" ? { status: detail.status } : {}),
		...(detail?.retryable === false ? { retryable: false } : {}),
		...(result._meta?.[CREDENTIAL_MISSING_META_KEY] === true
			? { credentialMissing: true }
			: {}),
	});
}

function skillWorkflowRunId(value: unknown): string | null {
	const result = recordFrom(value);
	if (!result) return null;
	const candidates = [
		result.runId,
		recordFrom(result.data)?.runId,
		recordFrom(result.structuredContent)?.runId,
	];
	const runId = candidates.find(
		(candidate) =>
			typeof candidate === "string" &&
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
				candidate,
			),
	);
	return typeof runId === "string" ? runId : null;
}

/**
 * Chars a direct MCP client's model would have read for this inner result:
 * its text parts, or the structured content when there is no text.
 */
function callToolResultChars(result: {
	content?: Array<{ type: string; text?: string }>;
	structuredContent?: unknown;
}): number {
	let chars = 0;
	for (const part of result.content ?? [])
		if (part.type === "text") chars += part.text?.length ?? 0;
	if (chars === 0 && result.structuredContent !== undefined)
		chars = JSON.stringify(result.structuredContent)?.length ?? 0;
	return chars;
}

function splitToolArgs(args: Record<string, unknown>): {
	toolArgs: Record<string, unknown>;
	inlineExtra: { _meta?: Record<string, unknown> } | undefined;
} {
	const { _meta, ...toolArgs } = args;
	return {
		toolArgs,
		inlineExtra: isRecord(_meta) ? { _meta } : undefined,
	};
}

export async function executeCodeModeInnerTool(
	serverCtx: ServerContext,
	tool: AppTool,
	executionRefs: CodeModeExecutionRefs,
	{
		namespace: ns,
		safeName,
		ownerKey,
	}: ReturnType<typeof projectedToolIdentity>,
	args: Record<string, unknown>,
	refuse: (
		args: Record<string, unknown>,
		gate: Parameters<typeof recordGatewayRefusal>[1],
		reason: string,
	) => Promise<unknown>,
): Promise<unknown> {
	if (
		isRecord(args) &&
		isRecord(args.args) &&
		!Object.hasOwn(codeModeToolInputSchema(tool).properties ?? {}, "args")
	) {
		throw new Error(
			`${ns}.${safeName}: pass inputs at the top level, not under args. Call ${ns}.${safeName}({ ...inputs }) instead of ${ns}.${safeName}({ args: { ...inputs } }).`,
		);
	}
	const retryKey = buildIdenticalCallKey(ownerKey, args);
	let actionReceipt: ActionReceipt | undefined;
	let admitted = false;
	const declaredAnnotations = resolveWireAnnotations(tool);
	const readOnly =
		declaredAnnotations?.readOnlyHint === true &&
		declaredAnnotations.destructiveHint !== true;
	const runTool = async () => {
		if (executionRefs.approvalResult)
			throw new Error("Destructive approval pending");
		const { toolArgs, inlineExtra } = splitToolArgs(args);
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
			executionRefs.returnedOpaqueByNamespace.get(ns),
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
			assertCodeModeInnerToolAuthorized(serverCtx, tool, ns, toolArgs, bounded);
		} catch (error) {
			if (error instanceof CodeModeAuthorizationError) {
				executionRefs.authorizationDenial ??= error;
				emitCodeModeAuthorizationDenied(
					serverCtx,
					tool,
					ns,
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
			annotations: declaredAnnotations,
			args: toolArgs,
			toolName: `${ns}.${safeName}`,
			surface: "mcp_codemode",
			toolGateway,
			approval: {
				toolName: `${ns}.${safeName}`,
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
		admitted = true;
		if (admission.failure) {
			if (admission.failure._meta?.[INPUT_REQUIRED_META_KEY]) {
				executionRefs.approvalResult = admission.failure;
			}
			throw new Error(callToolResultText(admission.failure));
		}
		const { executionArgs } = admission;

		const payment = await checkToolPayment({
			agent: serverCtx,
			tool,
			args: executionArgs,
			extra: executionRefs.paymentExtra ?? inlineExtra,
		}).catch(async (error: unknown) => {
			await admission.settle({
				status: "not_applied",
				error: "payment_check_failed",
			});
			throw error;
		});
		if (!payment.paid) {
			await admission.settle({
				status: "not_applied",
				error: "payment_required",
			});
			return payment.result;
		}

		const adapterScope = parseAdapterScope(tool.adapterScope);
		const resultStrategy = (tool.resultStrategy ?? "text") as ResultStrategy;

		const rpcStart = Date.now();
		const innerCallOrdinal = executionRefs.rpcCallCount++;
		let rpcSuccess = true;
		let innerResultChars = 0;
		try {
			const result = await executeTool(serverCtx, tool, executionArgs, {
				signal: executionRefs.signal,
				adapterScope,
				resultStrategy,
				executionId: executionRefs.executionId,
				// Inner calls return durable handles as data for the caller to poll.
				clientSupportsTasks: true,
				secretEgressDecision: secretEgress.decision,
				toolGateway,
				ownerHostSession: executionRefs.ownerHostSession,
				verifiedHomeAgentPrincipalId: admission.verifiedHomeAgentPrincipalId,
				verifiedOwnerToolUserId: admission.verifiedOwnerToolUserId,
				...(nativeCandidate
					? { expectedNativePolicyRevalidate: nativeCandidate.revalidate }
					: {}),
				...(candidate ? { expectedPolicyProbe: candidate.probe } : {}),
				homeApprovedCall: isApprovedReplayCall(serverCtx, {
					extra: approvalExtra,
				}),
			});
			innerResultChars = callToolResultChars(result);
			executionRefs.innerPayloadChars += innerResultChars;
			const credential = recordFrom(
				result._meta?.[CONNECTED_CREDENTIAL_META_KEY],
			);
			if (credential) {
				(executionRefs.credentialReceipts ??= []).push({
					call: innerCallOrdinal,
					credential,
				});
			}
			if (result.isError) {
				rpcSuccess = false;
				throw innerToolError(result);
			}
			collectCodeModeCollectionRead({
				meta: result._meta,
				executionId: executionRefs.executionId,
				innerCallOrdinal,
				into: executionRefs.collectionReads,
			});
			const settlement = await settleToolPayment(serverCtx, payment.settlement);
			if (!settlement.settled) {
				rpcSuccess = false;
				throw new Error(callToolResultText(settlement.result));
			}
			const paymentResponse =
				settlement.paymentResponse ?? payment.paymentResponse;
			const paidResult = attachPaymentResponseMeta(result, paymentResponse);
			collectCodeModeReadObservation({
				meta: paidResult._meta,
				executionId: executionRefs.executionId,
				innerCallOrdinal,
				into: executionRefs.readObservations,
			});
			if (paymentResponse) {
				executionRefs.paymentResponses.push(paymentResponse);
			}
			if (paidResult.isError) {
				// An inner MCP failure must fail the Code Mode program. Merely
				// recording failed telemetry and then returning the text lets
				// `await namespace.tool()` resolve to an error-looking string;
				// the outer `code` tool and callers such as Home write settlement
				// then record a provider failure as successful execution.
				rpcSuccess = false;
				throw innerToolError(paidResult);
			}

			const normalizedResult = unwrapCallToolResult(paidResult, tool.toolId);
			let returnedOpaque = executionRefs.returnedOpaqueByNamespace.get(ns);
			if (!returnedOpaque) {
				returnedOpaque = new Set();
				executionRefs.returnedOpaqueByNamespace.set(ns, returnedOpaque);
			}
			collectReturnedOpaqueValues(normalizedResult, returnedOpaque);
			if (declaredAnnotations?.readOnlyHint === false)
				actionReceipt = recordFrom(
					recordFrom(paidResult._meta)?.[ACTION_RECEIPT_META_KEY],
				) as unknown as ActionReceipt | undefined;
			const normalizedRecord = recordFrom(normalizedResult);
			if (normalizedRecord) {
				const {
					appCapabilities: _appCapabilities,
					layoutSpec,
					...data
				} = normalizedRecord;
				return attachCodeModeWidgetMetadata(
					actionReceipt
						? { ...data, actionReceipt }
						: Object.keys(data).length > 0
							? data
							: normalizedRecord,
					serverCtx,
					tool,
					recordFrom(layoutSpec) ?? undefined,
				);
			}
			return normalizedResult;
		} catch (err) {
			rpcSuccess = false;
			throw err;
		} finally {
			const durationMs = Date.now() - rpcStart;
			await admission.settle(
				rpcSuccess
					? { status: "applied", durationMs }
					: {
							status: "not_applied",
							error: "inner_tool_failed",
							durationMs,
						},
			);
			executionRefs.rpcNamespaces.add(ns);
			writeCodeModeLog(() =>
				console.log(
					JSON.stringify({
						_cm: "rpc",
						...codeModeTailContext(serverCtx, executionRefs.executionId),
						ns,
						tool: safeName,
						durationMs,
						innerResultChars,
						success: rpcSuccess,
					}),
				),
			);
			writeCodeModeAnalytics(serverCtx, {
				eventType: "rpc",
				appId: serverCtx.appId,
				appSlug: serverCtx.appSlug,
				organizationId: serverCtx.app.organizationId,
				toolName: `${ns}.${safeName}`,
				sessionId: codeModeAnalyticsSessionId(serverCtx.callerIdentity),
				userId: serverCtx.callerIdentity?.userId,
				tediId: serverCtx.callerIdentity?.tediId,
				authType: serverCtx.callerIdentity?.authType,
				executionId: executionRefs.executionId,
				traceId: serverCtx.traceId,
				durationMs,
				innerResultChars,
				success: rpcSuccess,
			});
		}
	};
	const runWithEvidence = async () => {
		// Queued writes must see the preceding call's verdict before dispatch.
		const retryState = executionRefs.failureBudget.state(retryKey);
		if (retryState.blocked) {
			await refuse(args, "budget", "identical_call_blocked");
			throw new Error(
				"Identical call blocked after failure. Stop retrying and check the original error.",
			);
		}
		try {
			const result = await runTool();
			const evidence = buildCompletionEvidence({
				operation: safeName,
				result,
				retryKey,
				attempts: retryState.attempts,
				limit: retryState.limit,
			});
			const updatedRetryState =
				evidence.status === "failed" || evidence.status === "partial"
					? executionRefs.failureBudget.recordFailure(retryKey)
					: executionRefs.failureBudget.recordSuccess(retryKey);
			const resultRecord = recordFrom(result);
			if (
				safeName === "run_skill_workflow" &&
				evidence.status === "succeeded"
			) {
				const runId = skillWorkflowRunId(result);
				if (runId && executionRefs.skillWorkflowRunIds.size < 40)
					executionRefs.skillWorkflowRunIds.add(runId);
			}
			const resultError =
				evidence.status === "failed" || evidence.status === "partial"
					? typeof resultRecord?.error === "string"
						? resultRecord.error
						: typeof resultRecord?.message === "string"
							? resultRecord.message
							: undefined
					: undefined;
			const { integrity } = resolveToolTrustLabel({
				transport: tool.config?.transport,
				sensitiveData: tool.sensitiveData,
			});
			executionRefs.trust[integrity].add(`${ns}.${safeName}`);
			executionRefs.toolReceipts.push({
				operation: `${ns}.${safeName}`,
				status: evidence.status,
				...(readOnly ? { readOnly: true as const } : {}),
				...(actionReceipt ? { actionReceipt } : {}),
				...(resultError ? { error: resultError.slice(0, 300) } : {}),
			});
			if (readOnly) return resultRecord ?? { value: result };
			return withCompletionEvidence(safeName, result, {
				key: retryKey,
				attempts: updatedRetryState.attempts,
				limit: updatedRetryState.limit,
			});
		} catch (error) {
			if (!admitted && !(error instanceof CodeModePayloadBudgetError)) {
				// Stopped before the gates ran, so admission wrote no record.
				const secretEgressDenied =
					(error as { code?: unknown } | null)?.code === "SECRET_EGRESS_DENIED";
				await refuse(
					args,
					secretEgressDenied ? "secret_egress" : "tool_scope",
					secretEgressDenied ? "secret_egress_denied" : "pre_admission_refused",
				);
			}
			if (error instanceof Error) {
				const detail = error as Error & {
					code?: unknown;
					status?: unknown;
					retryable?: unknown;
				};
				if (detail.code === "SECRET_EGRESS_DENIED") {
					executionRefs.secretEgressError ??= {
						message: detail.message,
						...(typeof detail.code === "string" ? { code: detail.code } : {}),
						...(typeof detail.status === "number"
							? { status: detail.status }
							: {}),
						...(typeof detail.retryable === "boolean"
							? { retryable: detail.retryable }
							: {}),
					};
				}
			}
			const retryable =
				!(error instanceof Error) ||
				(error as Error & { retryable?: boolean }).retryable !== false;
			if ((error as { credentialMissing?: unknown } | null)?.credentialMissing)
				executionRefs.credentialMissingCalls += 1;
			if (retryable) executionRefs.failureBudget.recordFailure(retryKey);
			else executionRefs.failureBudget.recordNonRetryableFailure(retryKey);
			executionRefs.toolReceipts.push({
				operation: `${ns}.${safeName}`,
				status: "failed",
				...(readOnly ? { readOnly: true as const } : {}),
				error: (error instanceof Error ? error.message : String(error)).slice(
					0,
					300,
				),
			});
			throw error;
		}
	};
	return isModernMcpRequest(executionRefs.approvalExtra?._meta) ||
		isSideEffectfulTool(tool.annotations)
		? runSerializedSideEffect(executionRefs, runWithEvidence)
		: runWithEvidence();
}
