import { RUNNER_AUXILIARY_PROXIES_SOURCE } from "./runner-auxiliary-proxies";
import { RUNNER_CALL_APPROVAL_SOURCE } from "./runner-call-approval";
import { FACTORY_WORK_DEFAULTS_SOURCE } from "./runner-factory-work-defaults";
import {
	MCP_COMPLETION_FAILURE_INSPECTOR_SOURCE,
	MCP_PROVIDER_CONFIRMATION_INSPECTOR_SOURCE,
} from "./runner-mcp-result";
import { RUNNER_NETWORK_RECEIPTS_SOURCE } from "./runner-network-receipts";
import { RUNNER_RPC_CALL_HELPERS_SOURCE } from "./runner-rpc-call-helpers";
import { RUNNER_RPC_RECEIPTS_SOURCE } from "./runner-rpc-receipts";
import { WORKFLOW_TOOL_REFUSAL_PATTERN } from "./workflow-call-outcome";

export const RUNNER_RPC_SOURCE = `${RUNNER_RPC_CALL_HELPERS_SOURCE}
${RUNNER_RPC_RECEIPTS_SOURCE}
${FACTORY_WORK_DEFAULTS_SOURCE}
${MCP_COMPLETION_FAILURE_INSPECTOR_SOURCE}
${MCP_PROVIDER_CONFIRMATION_INSPECTOR_SOURCE}

function errorSnapshot(error) {
  const message = error && error.message ? workflowString(error.message) : workflowString(error);
  const inferred = matchWorkflowString(message, /^([A-Z][A-Z0-9_]+):/);
  return {
    name: error && error.name ? workflowString(error.name) : "Error",
    message,
    code: error && typeof error.code === "string"
      ? error.code
      : inferred ? inferred[1] : undefined,
  };
}

function permanentBridgeError(error) {
  const message = error && error.message ? workflowString(error.message) : workflowString(error);
  if (testWorkflowRegex(/CAPABILITY_NOT_DECLARED|ANNOTATION_VIOLATION|MCP_INPUT_REQUIRED|MCP_TASK_(?:FAILED|CANCELLED):|MCP_UPSTREAM_RESPONSE_TOO_LARGE|WORKFLOW_CALL_CONTEXT_INVALID|WORKFLOW_TEDI_TASK_ORIGIN_MISMATCH|MCP_TARGET_UNRESOLVED|MCP_BRIDGE_MISSING|(?:^|:\\s)(?:BAD_REQUEST|NOT_FOUND):|Input validation failed|unauthorized|forbidden|AUTH_/i, message)) {
    return true;
  }
  const statusMatch = matchWorkflowString(message, /MCP upstream returned\\s+(\\d{3})/i);
  if (!statusMatch) return false;
  const status = workflowNumber(statusMatch[1]);
  return status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429;
}

function normalizeBridgeError(error, resumedApproval) {
  if (error instanceof NonRetryableError || (!resumedApproval && !permanentBridgeError(error))) return error;
  const message = error && error.message ? workflowString(error.message) : workflowString(error);
  return new NonRetryableError(message, error && error.name ? workflowString(error.name) : "McpPermanentError");
}

${RUNNER_NETWORK_RECEIPTS_SOURCE}
${RUNNER_CALL_APPROVAL_SOURCE}
function buildMcpProxy(env, runContext) {
  const bridge = env.__MCP_BRIDGE__;
  if (!bridge || typeof bridge.call !== "function") {
    throw createWorkflowError("MCP_BRIDGE_MISSING: tenant capability bridge is unavailable");
  }
  return createWorkflowProxy({}, {
    get(_t, namespace) {
      if (typeof namespace !== "string") return undefined;
      return createWorkflowProxy({}, {
        get(__t, method) {
          if (typeof method !== "string") return undefined;
          return (args) => {
            const active = workflowCallContext.getStore();
            if (!active || active.enabled !== true) {
              return rejectWorkflowPromise(new NonRetryableError(
                "MCP_OUTSIDE_STEP: env.MCP calls must run inside a step.do callback or rollback handler",
                "McpOutsideStepError",
              ));
            }
            const operation = (async () => {
              // Nothing runs after a parked call: the resumed step repeats this
              // attempt from its recorded calls and must reach the same point.
              if (active.approvalRequired) throw active.approvalRequired.error;
              // Allocate before the first await so concurrent calls retain the
              // deterministic source-order ordinal for this attempt.
              const ordinal = active.nextOrdinal++;
              const workflow = {
                stepName: active.stepName,
                stepCount: active.stepCount,
                stepType: "do",
                attempt: active.attempt,
                phase: active.phase,
                ordinal,
              };
              const effectiveArgs = factoryWorkDefaults(namespace, method, args, runContext.factory);
              const requestJson = stringifyWorkflowJson(effectiveArgs);
              const requestArgs = parseWorkflowJson(requestJson);
              const requestDigest = await digestWorkflowHex(requestJson);
              if (active.continuationBinding && (ordinal !== 1 || namespace !== active.continuationBinding.namespace ||
                  method !== active.continuationBinding.method || requestDigest !== active.continuationBinding.requestDigest)) {
                throw new NonRetryableError("MCP_CONNECTION_RECOVERY_CALL_CHANGED: the pending operation changed");
              }
              const recorded = recordedWorkflowCall(active, { ordinal, namespace, method, requestDigest });
              if (recorded) return replayWorkflowCall(active, recorded);
              const identity = await buildCallIdentity(
                runContext.runId,
                runContext.executionEpoch,
                namespace,
                method,
                workflow,
              );
              const path = "epochs/" + runContext.executionEpoch + "/steps/"
                + active.stepPathSegment + "/" + (active.nativeStepCount || active.stepCount)
                + "/attempts/" + active.attempt + "/calls/" + active.phase + "/" + ordinal + ".json";
              const t0 = workflowNowMs();
              const startedAt = workflowIsoNow();
              const started = {
                schemaVersion: 2,
                kind: "workflow_mcp_call",
                executionEpoch: runContext.executionEpoch,
                step: { id: identity.stepId, name: active.stepName, count: active.stepCount },
                attempt: active.attempt,
                phase: active.phase,
                ordinal,
                namespace,
                method,
                callId: identity.callId,
                idempotencyKey: identity.idempotencyKey,
                idempotency: {
                  key: identity.idempotencyKey,
                  requested: true,
                  providerConfirmation: "unknown",
                },
                status: "started",
                startedAt,
                // Bounded request snapshot: the decision-provenance surfaces
                // rationale, dashboard "What the AI was asked") read this back.
                request: active.sensitiveEvidence
                  ? redactedMcpEvidence()
                  : boundedEvidenceValue(requestArgs),
              };
              await persistArtifact(env, { path, value: started, outcome: "pending", attempt: active.attempt });
              let tediTaskReference;
              let parked = false;
              const resumedApproval = isParkedWorkflowCall(active, ordinal);
              try {
                const bridgeResult = await observeRpcCall(bridge.call({
                  namespace,
                  method,
                  args: requestArgs,
                  workflow,
                  sensitiveOutput: active.sensitiveEvidence,
                  receiptStepCount: active.nativeStepCount || active.stepCount,
                  ...(active.continuationBinding ? { connectionBinding: active.continuationBinding.recovery } : {}),
                  ...(canParkWorkflowCall(active) ? { approval: resumedApproval ? "resume" : "park" } : {}),
                }), namespace + "." + method);
                if (bridgeResult && bridgeResult.__tedixApprovalPending === true) {
                  const error = new NonRetryableError("MCP_APPROVAL_PENDING: " + namespace + "." + method + " waits for a person to approve it");
                  if (!active.approvalRequired) {
                    active.approvalRequired = { error, approval: bridgeResult.approval, ordinal, namespace, method, requestDigest };
                  }
                  parked = true;
                  await persistArtifact(env, { path, value: { ...started, status: "waiting" }, outcome: "pending", attempt: active.attempt });
                  throw error;
                }
                if (bridgeResult && bridgeResult.__tedixConnectionRequired === true) {
                  const recovery = bridgeResult.recovery;
                  if (!recovery || typeof recovery.connectionInstanceId !== "string" ||
                    !/^[0-9a-f-]{36}$/i.test(recovery.connectionInstanceId) ||
                    (recovery.scope !== "tenant" && recovery.scope !== "user")) {
                    throw new NonRetryableError("MCP_CONNECTION_RECOVERY_INVALID: invalid pinned credential outcome");
                  }
                  const error = new NonRetryableError("MCP_CONNECTION_REQUIRED: reconnect the selected account");
                  if (active.phase === "run" && ordinal === 1 && active.nextOrdinal === 2 && !active.directNetworkStarted) {
                    active.connectionRequired = { error, recovery, namespace, method, requestDigest };
                  }
                  throw error;
                }
                if (bridgeResult && (bridgeResult.__tedixMcpResult === true || bridgeResult.__tedixMcpFailure === true)) {
                  tediTaskReference = bridgeResult.tediTaskReference;
                  if (bridgeResult.__tedixMcpFailure === true) throw createWorkflowError(bridgeResult.error.message);
                }
                const result = bridgeResult && bridgeResult.__tedixMcpResult === true ? bridgeResult.value : bridgeResult;
                const reportedFailure = workflowMcpCompletionFailure(result);
                if (reportedFailure) {
                  const message = "MCP_TOOL_REPORTED_FAILURE: " + namespace + "." + method
                    + " returned completionEvidence.status=" + reportedFailure.status
                    + ": " + sliceWorkflowString(workflowString(reportedFailure.detail), 0, 1000);
                  if (reportedFailure.nonRetryable) {
                    throw new NonRetryableError(message, "McpToolReportedFailure");
                  }
                  throw createWorkflowError(message);
                }
                const providerConfirmation = workflowMcpProviderConfirmation(result);
                await persistArtifact(env, {
                  path,
                  value: {
                    ...started,
                    idempotency: {
                      ...started.idempotency,
                      providerConfirmation,
                    },
                    status: "succeeded",
                    completedAt: workflowIsoNow(),
                    durationMs: workflowNowMs() - t0,
                    ...(!active.sensitiveEvidence && tediTaskReference ? { tediTaskReference } : {}),
                    // Bounded response snapshot — same evidence budget as request.
                    response: active.sensitiveEvidence
                      ? redactedMcpEvidence()
                      : boundedEvidenceValue(result),
                  },
                  outcome: "success",
                  attempt: active.attempt,
                });
                const completed = { ordinal, namespace, method, requestDigest, value: stringifyWorkflowJson(result) };
                recordWorkflowCall(active, completed);
                // An engine retry of the resumed step must not send it again.
                if (resumedApproval) pushWorkflowArray(active.approvalContinuation.recordedCalls, completed);
                return result;
              } catch (error) {
                if (parked) throw error;
                // The gateway may already have consumed the single-use approval.
                const failure = normalizeBridgeError(error, resumedApproval);
                await persistArtifact(env, {
                  path,
                  value: {
                    ...started,
                    status: "failed",
                    completedAt: workflowIsoNow(),
                    durationMs: workflowNowMs() - t0,
                    ...(!active.sensitiveEvidence && tediTaskReference ? { tediTaskReference } : {}),
                    refused: testWorkflowRegex(new RegExp(${JSON.stringify(WORKFLOW_TOOL_REFUSAL_PATTERN)}, "i"), error && error.message ? workflowString(error.message) : workflowString(error)),
                    error: active.sensitiveEvidence
                      ? redactedErrorSnapshot()
                      : errorSnapshot(error),
                    retryable: !(failure instanceof NonRetryableError),
                  },
                  outcome: "failure",
                  attempt: active.attempt,
                });
                recordWorkflowCall(active, {
                  ordinal, namespace, method, requestDigest,
                  error: {
                    name: failure && failure.name ? workflowString(failure.name) : "Error",
                    message: failure && failure.message ? workflowString(failure.message) : workflowString(failure),
                    permanent: failure instanceof NonRetryableError,
                  },
                });
                throw failure;
              }
            })();
            return trackWorkflowOperation(active, operation);
          };
        }
      });
    }
  });
}

${RUNNER_AUXILIARY_PROXIES_SOURCE}`;
