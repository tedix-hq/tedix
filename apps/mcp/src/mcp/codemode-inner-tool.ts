import { resolveToolTrustLabel } from "@tedix/mcp-shared/content-sanitize";
import type {
	CatalogToolAnnotations,
	projectedToolIdentity,
} from "./codemode-catalog-entries";
import {
	admitCodeModeInnerTool,
	assertCodeModeArgumentShape,
	type RefuseCodeModeInnerTool,
} from "./codemode-dispatch-guards";
import { buildIdenticalCallKey } from "@tedix/tedi-codemode-core/failure-budget";
import {
	withCompletionEvidence,
	buildCompletionEvidence,
} from "@tedix/api-contract/utils/completion-evidence";
import {
	type ActionReceipt,
	ACTION_RECEIPT_META_KEY,
} from "@tedix/api-contract/utils/action-receipt";
import { type ServerContext, type AppTool } from "./server-context";
import { codeModeAnalyticsSessionId } from "./caller-identity-resolution";
import { resolveWireAnnotations } from "./tool-registration-policy";
import { parseAdapterScope } from "@tedix/api-contract/schemas/tool-adapter-scope";
import type { ResultStrategy } from "@tedix/api-contract/schemas/tool-result-strategy";
import { callToolResultText } from "./governance";
import { isApprovedReplayCall } from "./owner-tool-approval";
import { isModernMcpRequest } from "@tedix/mcp-shared/protocol";
import { INPUT_REQUIRED_META_KEY } from "./mrtr";
import { checkToolPayment, attachPaymentResponseMeta } from "./payments";
import { settleToolPayment } from "./payments-settlement";
import { executeTool } from "./tool-execution";
import { isHighRiskWrite } from "./tool-risk-policy";
import { collectReturnedOpaqueValues } from "./utils/secret-egress-returned-values";
import {
	CONNECTED_CREDENTIAL_META_KEY,
	collectCodeModeCollectionRead,
	collectCodeModeReadObservation,
	attachCodeModeWidgetMetadata,
	innerToolError,
} from "./codemode-results";
import {
	CMS_DRAFT_PREVIEW_META_KEY,
	readCmsDraftPreview,
	SKILL_CALL_APPROVAL_PENDING_META_KEY,
	unwrapCallToolResult,
} from "@tedix/mcp-shared/tool-result";
import {
	runSerializedSideEffect,
	CodeModePayloadBudgetError,
	type CodeModeExecutionRefs,
} from "./codemode-execution";
import {
	codeModeTailContext,
	writeCodeModeLog,
	writeCodeModeAnalytics,
} from "./codemode-telemetry";
import { asRecord } from "@tedix/api-contract/utils/is-record";

function isSideEffectfulTool(
	annotations: CatalogToolAnnotations | null,
): boolean {
	return annotations?.readOnlyHint !== true;
}

function skillWorkflowRunId(value: unknown): string | null {
	const result = asRecord(value);
	if (!result) return null;
	const candidates = [
		result.runId,
		asRecord(result.data)?.runId,
		asRecord(result.structuredContent)?.runId,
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

/**
 * Chars the sandbox receives for this inner result. `unwrapCallToolResult`
 * hands back structured content whenever it is present, which can be 100x
 * the text preview a direct client reads.
 */
function sandboxResultChars(
	result: { structuredContent?: unknown },
	textChars: number,
): number {
	if (result.structuredContent === undefined) return textChars;
	try {
		return JSON.stringify(result.structuredContent)?.length ?? 0;
	} catch {
		return textChars;
	}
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
	refuse: RefuseCodeModeInnerTool,
): Promise<unknown> {
	const toolName = `${ns}.${safeName}`;
	assertCodeModeArgumentShape(tool, toolName, args);
	const retryKey = buildIdenticalCallKey(ownerKey, args);
	let actionReceipt: ActionReceipt | undefined;
	let admitted = false;
	const declaredAnnotations = resolveWireAnnotations(tool);
	const readOnly =
		declaredAnnotations?.readOnlyHint === true &&
		declaredAnnotations.destructiveHint !== true;
	const runTool = async () => {
		const {
			admission,
			approvalExtra,
			candidate,
			inlineExtra,
			nativeCandidate,
			secretEgress,
			toolGateway,
		} = await admitCodeModeInnerTool({
			serverCtx,
			tool,
			executionRefs,
			namespace: ns,
			toolName,
			args,
			annotations: declaredAnnotations,
			refuse,
		});
		admitted = true;
		if (admission.failure) {
			if (
				admission.failure._meta?.[INPUT_REQUIRED_META_KEY] ||
				admission.failure._meta?.[SKILL_CALL_APPROVAL_PENDING_META_KEY]
			) {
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
				verifiedHomeConnection: admission.verifiedHomeConnection,
				verifiedOwnerToolUserId: admission.verifiedOwnerToolUserId,
				verifiedOwnerToolAgent: admission.verifiedOwnerToolAgent,
				expectedPolicyCredential: admission.skillConsentCredential,
				...(nativeCandidate
					? { expectedNativePolicyRevalidate: nativeCandidate.revalidate }
					: {}),
				...(candidate ? { expectedPolicyProbe: candidate.probe } : {}),
				homeApprovedCall: isApprovedReplayCall(serverCtx, {
					extra: approvalExtra,
				}),
			});
			innerResultChars = callToolResultChars(result);
			executionRefs.innerPayloadChars += sandboxResultChars(
				result,
				innerResultChars,
			);
			const credential = asRecord(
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
			const draftPreview = readCmsDraftPreview(
				result._meta?.[CMS_DRAFT_PREVIEW_META_KEY],
			);
			if (draftPreview) executionRefs.draftPreview = draftPreview;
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
				actionReceipt = asRecord(
					asRecord(paidResult._meta)?.[ACTION_RECEIPT_META_KEY],
				) as unknown as ActionReceipt | undefined;
			const normalizedRecord = asRecord(normalizedResult);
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
					asRecord(layoutSpec) ?? undefined,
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
				toolName,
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
		if (
			tool.config?.endpoint === "kernelRuntime/readRunEvents" &&
			typeof args.waitMs === "number" &&
			args.waitMs > 0 &&
			!args.tail
		) {
			if (executionRefs.runEventLongPollUsed) {
				await refuse(args, "budget", "run_event_long_poll_already_used");
				throw new Error(
					"Code Mode allows one read_run_events long poll per call. Continue from the last offset in a new Code Mode call, or use waitMs: 0 to read available events.",
				);
			}
			executionRefs.runEventLongPollUsed = true;
		}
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
			if (
				evidence.status === "succeeded" &&
				isHighRiskWrite(tool, declaredAnnotations)
			)
				executionRefs.appliedHighRiskWrite = true;
			const updatedRetryState =
				evidence.status === "failed" || evidence.status === "partial"
					? executionRefs.failureBudget.recordFailure(retryKey)
					: executionRefs.failureBudget.recordSuccess(retryKey);
			const resultRecord = asRecord(result);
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
			executionRefs.trust[integrity].add(toolName);
			executionRefs.toolReceipts.push({
				operation: toolName,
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
				operation: toolName,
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
