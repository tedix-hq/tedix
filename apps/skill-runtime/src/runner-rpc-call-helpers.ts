export const RUNNER_RPC_CALL_HELPERS_SOURCE = `// Outer RPC-boundary guard for env.MCP calls. Generous because some tools are
// legitimately slow: git-backed artifact_read/write_file, and run_tedi_turn
// (which runs a full LLM turn — a report-generating judgment turn settles in
// ~30-90s). The per-step step.do timeout the tenant sets is the real governor;
// this only trips on a genuinely hung RPC. Must be >= the inner mcp-bridge
// MCP_BRIDGE_TIMEOUT_MS so it never preempts a legit in-flight call.
const BRIDGE_CALL_TIMEOUT_MS = 240000;

function disposeRpcValue(value) {
  const dispose = getWorkflowDispose(value) || (value && value.dispose);
  if (typeof dispose === "function") {
    try {
      callWorkflowFunction(dispose, value, []);
    } catch (e) {
      warnWorkflow("rpc_dispose threw", e && e.message);
    }
  }
}

function withBridgeTimeout(promise, label) {
  return withWorkflowTimeout(promise, label, BRIDGE_CALL_TIMEOUT_MS);
}

function observeRpcCall(call, label) {
  const observed = finallyWorkflowPromise(
    thenWorkflowPromise(resolveWorkflowPromise(call), (result) => {
      disposeRpcValue(result);
      return result;
    }),
    () => disposeRpcValue(call),
  );
  return withBridgeTimeout(observed, label);
}

function runWithWorkflowCallContext(active, callback) {
  return workflowCallContext.run(active, async () => {
    try {
      const value = await callback();
      // A tenant may forget to await fetch() or env.MCP. Keep the native step
      // open until every operation initiated under its authority has settled;
      // an unobserved rejection fails the step instead of being cached as a
      // false success.
      await drainWorkflowOperations(active);
      return value;
    } catch (error) {
      // Preserve the original callback/network error, but do not return while
      // other already-started requests are still in flight.
      try {
        await drainWorkflowOperations(active);
      } catch {}
      throw error;
    } finally {
      active.enabled = false;
    }
  });
}

async function buildStepId(runId, executionEpoch, stepType, stepName, stepCount) {
  const stepHash = await digestWorkflowHex(frameWorkflowIdentity([runId, executionEpoch, stepType, stepName, stepCount]));
  return "wfstep_" + stepHash;
}

async function buildCallIdentity(runId, executionEpoch, namespace, method, context) {
  const stepId = await buildStepId(runId, executionEpoch, context.stepType, context.stepName, context.stepCount);
  const idempotencyHash = await digestWorkflowHex(frameWorkflowIdentity([
    runId,
    executionEpoch,
    context.stepType,
    context.stepName,
    context.stepCount,
    context.phase,
    namespace,
    method,
    context.ordinal,
  ]));
  const callHash = await digestWorkflowHex(frameWorkflowIdentity([idempotencyHash, context.attempt]));
  return {
    stepId,
    idempotencyKey: "wfidem_" + idempotencyHash,
    callId: "wfcall_" + callHash,
  };
}
`;
