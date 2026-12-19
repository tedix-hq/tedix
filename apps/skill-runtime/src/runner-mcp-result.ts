export const MCP_COMPLETION_FAILURE_INSPECTOR_SOURCE = `
function workflowMcpCompletionFailure(result) {
  if (!result || typeof result !== "object") return null;
  const evidence = result.completionEvidence;
  if (!evidence || typeof evidence !== "object") return null;
  const status = evidence.status;
  if (status !== "failed" && status !== "canceled") return null;
  const retry = evidence.retry && typeof evidence.retry === "object"
    ? evidence.retry
    : null;
  const detail = typeof result.error === "string"
    ? result.error
    : typeof result.message === "string"
      ? result.message
      : evidence.operation
        ? String(evidence.operation) + " reported " + status
        : "tool reported " + status;
  return {
    status,
    detail,
    nonRetryable: retry?.blocked === true || retry?.retryable === false
      || /(?:^|:\\s)(?:BAD_REQUEST|NOT_FOUND):|Input validation failed/i.test(detail),
  };
}
`;

export const MCP_PROVIDER_CONFIRMATION_INSPECTOR_SOURCE = `
function workflowMcpProviderConfirmation(result) {
  if (!result || typeof result !== "object") return "unknown";
  const evidence = result.completionEvidence;
  if (!evidence || typeof evidence !== "object") return "unknown";
  const confirmation = evidence.providerConfirmation;
  if (typeof confirmation !== "string" || !testWorkflowRegex(/\\S/, confirmation)) {
    return "unknown";
  }
  return sliceWorkflowString(confirmation, 0, 500);
}
`;
