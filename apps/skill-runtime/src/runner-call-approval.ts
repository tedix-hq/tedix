/**
 * Waiting for a person inside a step. A Workflow cannot pause in the middle of
 * step.do, so the step ends with a marker that carries every call it already
 * completed. After the decision the step runs again: completed calls answer
 * from the marker without being sent, and only the approved call goes out.
 */
export const RUNNER_CALL_APPROVAL_SOURCE = `const APPROVAL_WAIT_TIMEOUT = "6 hours";
// The request expires after 24 hours, so the last check always finds an answer.
const APPROVAL_WAIT_ROUNDS = 5;
// A step result holds at most 1 MiB, and a character can take three bytes.
const APPROVAL_RECORD_CHARS = 300000;

function approvalEventType(approvalRequestId) {
  return "tool_approval_" + sliceWorkflowString(approvalRequestId, 0, 8) + sliceWorkflowString(approvalRequestId, 9, 13)
    + sliceWorkflowString(approvalRequestId, 14, 18) + sliceWorkflowString(approvalRequestId, 19, 23)
    + sliceWorkflowString(approvalRequestId, 24, 36);
}

function isParkedWorkflowCall(active, ordinal) {
  return workflowBoolean(active.approvalContinuation && active.approvalContinuation.call.ordinal === ordinal);
}

// Effects outside the record (direct network, evidence, reasoning) would
// repeat when the step runs again, so such a step keeps the plain refusal.
function canParkWorkflowCall(active) {
  return active.phase === "run" && !active.directNetworkStarted && !active.unrecordedCall &&
    !active.recordOverflow;
}

function recordedWorkflowCall(active, call) {
  const continuation = active.approvalContinuation;
  if (!continuation) return null;
  let known = null;
  for (let index = 0; index < continuation.recordedCalls.length; index++) {
    if (continuation.recordedCalls[index].ordinal === call.ordinal) known = continuation.recordedCalls[index];
  }
  const expected = known || (continuation.call.ordinal === call.ordinal ? continuation.call : null);
  if (expected && (expected.namespace !== call.namespace || expected.method !== call.method ||
      expected.requestDigest !== call.requestDigest)) {
    throw new NonRetryableError("MCP_APPROVAL_CALL_CHANGED: " + call.namespace + "." + call.method
      + " differs from the call this step made before it waited for approval");
  }
  return known;
}

function recordWorkflowCall(active, entry) {
  if (active.phase !== "run") return;
  active.recordedChars += stringifyWorkflowJson(entry).length;
  if (active.recordedChars > APPROVAL_RECORD_CHARS) active.recordOverflow = true;
  else pushWorkflowArray(active.recordedCalls, entry);
}

function replayWorkflowCall(active, entry) {
  recordWorkflowCall(active, entry);
  if (entry.error) {
    if (entry.error.permanent) throw new NonRetryableError(entry.error.message, entry.error.name);
    throw createWorkflowError(entry.error.message);
  }
  return entry.value === undefined ? undefined : parseWorkflowJson(entry.value);
}

function parkedWorkflowStep(active, logicalCount) {
  if (!active || !active.approvalRequired || !canParkWorkflowCall(active)) return null;
  const { approval, ordinal, namespace, method, requestDigest } = active.approvalRequired;
  return {
    __tedixPendingApproval: true,
    approval,
    call: { ordinal, namespace, method, requestDigest },
    recordedCalls: active.recordedCalls,
    logicalCount,
  };
}
`;
